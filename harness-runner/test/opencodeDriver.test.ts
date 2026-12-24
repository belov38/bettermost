import { getEventListeners } from "node:events";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProcessLedger } from "../src/core/processLedger.js";
import { buildV2PermissionRules, OpenCodeClient } from "../src/drivers/opencode/client.js";
import {
  extractApplyPatchChanges,
  extractOpenCodeFilePatches,
  extractOpenCodeUsageLimitResetAt,
  mapApprovalReply,
  mapFormAnswersToRecord,
  normalizeV2FormFields,
  OpenCodeDriver,
  OpenCodeRequestDeliveryError,
  type OpenCodeContextUsageUpdate,
} from "../src/drivers/opencode/opencodeDriver.js";
import type { RunnerEventPayload } from "../src/protocol/types.js";

const MOCK_OPENCODE_SCRIPT = fileURLToPath(
  new URL("./fixtures/mockOpenCodeServer.mjs", import.meta.url),
);
const MOCK_OPENCODE_V2_SCRIPT = fileURLToPath(
  new URL("./fixtures/mockOpenCodeV2Server.mjs", import.meta.url),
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("OpenCodeDriver (against mock OpenCode HTTP+SSE server via ProcessLedger)", () => {
  let tmpDir: string;
  let ledger: ProcessLedger;
  let driver: OpenCodeDriver;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-opencode-test-"));
    ledger = await ProcessLedger.create({ stateDir: path.join(tmpDir, "state") });
  });

  afterEach(async () => {
    if (driver) {
      await driver.shutdown();
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("probe() returns unavailable without throwing when opencode binary is missing, and returns version/models when installed", async () => {
    const missing = new OpenCodeDriver({
      binaryPath: "/nonexistent/opencode-binary",
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const unavail = await missing.probe();
    expect(unavail.driverKind).toBe("opencode");
    expect(unavail.status).toBe("unavailable");
    expect(unavail.models).toEqual([]);

    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      baseEnv: {
        ...process.env,
        BETTERMOST_RUNNER_TOKEN: "must_not_leak",
        OPENAI_API_KEY: "sk-test",
      },
    });

    const beforeBoot = await driver.probe();
    expect(beforeBoot.status).toBe("ready");
    expect(beforeBoot.version).toBe("1.19.6-mock");

    // Once server is started, probe() also reports live models from /provider
    await driver.ensureSession();
    const afterBoot = await driver.probe();
    expect(afterBoot.status).toBe("ready");
    expect(afterBoot.authStatus).toBe("authenticated");
    expect(afterBoot.models.map((m) => m.id)).toEqual([
      "openai/gpt-5",
      "anthropic/claude-sonnet-4-5",
    ]);
  });

  it("enforces singleflight startup (1 process for concurrent turns), Basic Auth, and clean dispose without orphans", async () => {
    const pidLogPath = path.join(tmpDir, "opencode-pids.log");
    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_OPENCODE_PID_LOG"],
      baseEnv: {
        ...process.env,
        MOCK_OPENCODE_PID_LOG: pidLogPath,
        BETTERMOST_RUNNER_TOKEN: "secret_must_never_leak",
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await Promise.all([
      driver.startTurn({
        runId: "run_c1",
        threadId: "th_c1",
        model: "openai/gpt-5",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "First concurrent turn",
      }),
      driver.startTurn({
        runId: "run_c2",
        threadId: "th_c2",
        model: "anthropic/claude-sonnet-4-5",
        runtimeMode: "full-access",
        interactionMode: "plan",
        cwd: tmpDir,
        prompt: "Second concurrent turn",
      }),
    ]);

    await waitForEvent(events, (e) => e.run_id === "run_c1" && e.kind === "run.completed");
    await waitForEvent(events, (e) => e.run_id === "run_c2" && e.kind === "run.completed");

    const pids = (await fs.readFile(pidLogPath, "utf8"))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(Number);
    expect(pids).toHaveLength(1);
    const serverPid = pids[0]!;
    expect(isPidAlive(serverPid)).toBe(true);

    const text2 = events
      .filter((e) => e.run_id === "run_c2" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text2).toContain("AGENT=plan");
    expect(text2).toContain("MODEL=anthropic/claude-sonnet-4-5");

    await driver.dispose();
    expect(isPidAlive(serverPid)).toBe(false);
  });

  it("streams text deltas + full snapshots without duplicating text, reasoning.delta/done, redacted tool_call items, and token usage", async () => {
    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_stream",
      threadId: "th_stream",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:STREAM_DELTA_AND_SNAPSHOT]",
    });

    const completed = await waitForEvent(events, (e) => e.kind === "run.completed");

    // Must emit ONLY one terminal event
    expect(events.filter((e) => e.kind === "run.completed")).toHaveLength(1);

    // Combined text deltas MUST equal "Hello world!" with zero duplication
    const text = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toBe("Hello world!");

    // Reasoning delta + done
    expect(
      events
        .filter((e) => e.kind === "reasoning.delta")
        .map((e) => String(e.data.delta))
        .join(""),
    ).toBe("Analyzing repository...");
    expect(events.some((e) => e.kind === "reasoning.done")).toBe(true);

    // Tool call running -> completed with secrets redacted
    const toolRunning = events.find(
      (e) => e.kind === "item.upsert" && e.data.kind === "tool_call" && e.data.status === "running",
    );
    const toolCompleted = events.find(
      (e) =>
        e.kind === "item.upsert" && e.data.kind === "tool_call" && e.data.status === "completed",
    );
    expect(toolRunning).toBeDefined();
    expect(toolCompleted).toBeDefined();
    expect(JSON.stringify(toolRunning?.data)).not.toContain("oc_secret_token_999");
    expect(JSON.stringify(toolCompleted?.data)).not.toContain("oc_secret_token_999");
    // Tool state.title must also be redacted (#18)
    expect(JSON.stringify(toolRunning?.data)).not.toContain("oc_title_secret_777");
    expect(JSON.stringify(toolCompleted?.data)).not.toContain("oc_title_secret_777");

    // Multi-step token usage summed across both assistant messages (#17):
    // msg1: 50/20/r5/c10 + msg2: 30/10/r7/c5 = 80/30/r12/c15 (total 137)
    expect(completed.data.usage).toEqual({
      input_tokens: 80,
      output_tokens: 30,
      cached_input_tokens: 15,
      reasoning_tokens: 12,
      total_tokens: 137,
    });
  });

  it("handles permission.asked v2 + v1 fallback on 404, question.asked round-trip, and strict request validation", async () => {
    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // 1. v2 permission + question
    await driver.startTurn({
      runId: "run_v2",
      threadId: "th_v2",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:PERMISSION_V2_AND_QUESTION]",
    });

    const permEv = await waitForEvent(
      events,
      (e) => e.run_id === "run_v2" && e.kind === "request.opened" && e.data.kind === "approval",
    );
    expect(permEv.data.native_request_id).toBe("perm_v2_1");
    expect(JSON.stringify(permEv.data.payload)).not.toContain("secret_perm_val");

    // Wrong run_id must reject
    await expect(
      driver.respondRequest({
        requestId: "r_bad",
        runId: "run_other",
        threadId: "th_v2",
        nativeRequestId: "perm_v2_1",
        status: "approved",
        response: { decision: "accept" },
      }),
    ).rejects.toThrow();

    await driver.respondRequest({
      requestId: "r_1",
      runId: "run_v2",
      threadId: "th_v2",
      nativeRequestId: "perm_v2_1",
      status: "approved",
      response: { decision: "accept" },
    });

    const qEv = await waitForEvent(
      events,
      (e) => e.run_id === "run_v2" && e.kind === "request.opened" && e.data.kind === "user_input",
    );
    expect(qEv.data.native_request_id).toBe("q_ask_1");

    await driver.respondRequest({
      requestId: "r_2",
      runId: "run_v2",
      threadId: "th_v2",
      nativeRequestId: "q_ask_1",
      status: "answered",
      response: { answers: { Target: ["linux"] } },
    });

    await waitForEvent(events, (e) => e.run_id === "run_v2" && e.kind === "run.completed");
    const v2Text = events
      .filter((e) => e.run_id === "run_v2" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(v2Text).toContain('"api":"v2"');
    expect(v2Text).toContain('"reply":"once"');
    expect(v2Text).toContain('[["linux"]]');

    // 2. v1 permission fallback when /permission/:id/reply returns 404
    await driver.startTurn({
      runId: "run_v1",
      threadId: "th_v1",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:PERMISSION_V1_FALLBACK]",
    });

    await waitForEvent(
      events,
      (e) => e.run_id === "run_v1" && e.kind === "request.opened" && e.data.native_request_id === "perm_v1_1",
    );
    await driver.respondRequest({
      requestId: "r_v1",
      runId: "run_v1",
      threadId: "th_v1",
      nativeRequestId: "perm_v1_1",
      status: "approved",
      response: { decision: "acceptForSession" },
    });

    await waitForEvent(events, (e) => e.run_id === "run_v1" && e.kind === "run.completed");
    const v1Text = events
      .filter((e) => e.run_id === "run_v1" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(v1Text).toContain('"api":"v1"');
    // OpenCode 1.x persists "always" across every future session of the project; acceptForSession must map to "once".
    expect(v1Text).toContain('"response":"once"');
  });

  it("recovers from 404 lost session with handoff, fails on transient 500 without wiping context, supports steerTurn, interruptTurn, unloadThread, and crash recovery", async () => {
    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // 1. 404 on getSession -> recovers via fresh session + handoff + session_lost flag
    const recovered = await driver.startTurn({
      runId: "run_lost",
      threadId: "th_lost",
      nativeThreadId: "missing_session_404",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Continue migration",
      handoff: {
        reason: "session_lost",
        summary: "Migrated tables to v2.",
        recent_turns: [{ role: "user", content: "Migrate tables" }],
      },
    });
    expect(recovered.nativeThreadId).toBeTruthy();
    expect(recovered.nativeThreadId).not.toBe("missing_session_404");

    await waitForEvent(events, (e) => e.run_id === "run_lost" && e.kind === "run.completed");
    const startedLost = events.find((e) => e.run_id === "run_lost" && e.kind === "run.started");
    expect(startedLost?.data.session_lost).toBe(true);
    const lostText = events
      .filter((e) => e.run_id === "run_lost" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(lostText).toContain("Migrated tables to v2.");

    // 2. Transient 500 on getSession without handoff -> throws/fails without wiping context
    await expect(
      driver.startTurn({
        runId: "run_500",
        threadId: "th_500",
        nativeThreadId: "transient_500_sess",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Keep going",
      }),
    ).rejects.toThrow(/500|transient/i);

    // 3. steerTurn + interruptTurn
    const startedCtl = await driver.startTurn({
      runId: "run_ctl",
      threadId: "th_ctl",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:STEER_AND_ABORT]",
    });
    await waitForEvent(
      events,
      (e) => e.run_id === "run_ctl" && e.kind === "text.delta" && String(e.data.delta).includes("STARTED"),
    );

    await driver.steerTurn({
      runId: "run_ctl",
      threadId: "th_ctl",
      message: "Check error paths",
    });
    await waitForEvent(
      events,
      (e) =>
        e.run_id === "run_ctl" &&
        e.kind === "text.delta" &&
        String(e.data.delta).includes("STEERED:Check error paths"),
    );

    await driver.interruptTurn({ runId: "run_ctl", threadId: "th_ctl", reason: "user_stop" });
    await waitForEvent(events, (e) => e.run_id === "run_ctl" && e.kind === "run.interrupted");

    await driver.unloadThread({ threadId: "th_ctl", nativeThreadId: startedCtl.nativeThreadId });

    // 4. Crash recovery: server exits mid-turn -> run.failed, next startTurn restarts cleanly!
    await driver.startTurn({
      runId: "run_crash",
      threadId: "th_crash",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:CRASH_MID_TURN]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_crash" && e.kind === "run.failed");

    await driver.startTurn({
      runId: "run_after_crash",
      threadId: "th_after_crash",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Back online",
    });
    await waitForEvent(events, (e) => e.run_id === "run_after_crash" && e.kind === "run.completed");
    const recoveredText = events
      .filter((e) => e.run_id === "run_after_crash" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(recoveredText).toContain("ECHO:Back online");
  });

  it("expires pending permission requests on interruptTurn and connects to an external OPENCODE_SERVER_URL with Basic Auth", async () => {
    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_int_perm",
      threadId: "th_int_perm",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:PERMISSION_V2_AND_QUESTION]",
    });

    await waitForEvent(
      events,
      (e) =>
        e.run_id === "run_int_perm" &&
        e.kind === "request.opened" &&
        e.data.native_request_id === "perm_v2_1",
    );

    await driver.interruptTurn({
      runId: "run_int_perm",
      threadId: "th_int_perm",
      reason: "user_stop",
    });

    await waitForEvent(
      events,
      (e) =>
        e.run_id === "run_int_perm" &&
        e.kind === "request.expired" &&
        e.data.native_request_id === "perm_v2_1",
    );
    await waitForEvent(
      events,
      (e) => e.run_id === "run_int_perm" && e.kind === "run.interrupted",
    );

    // Connect a second OpenCodeDriver directly to an externally managed mock OpenCode server
    const extPass = "external_test_password_123";
    const extHandle = await ledger.spawn(
      process.execPath,
      [MOCK_OPENCODE_SCRIPT, "serve", "--hostname", "127.0.0.1", "--port", "0"],
      {
        cwd: tmpDir,
        env: { ...process.env, OPENCODE_SERVER_PASSWORD: extPass },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      const extUrl = await new Promise<string>((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error("Timed out waiting for mock external server")), 5_000);
        extHandle.child.stdout?.setEncoding("utf8");
        extHandle.child.stdout?.on("data", (chunk: string) => {
          out += chunk;
          const m = /listening on (http:\/\/[^\s]+)/i.exec(out);
          if (m?.[1]) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
      });

      const extDriver = new OpenCodeDriver({
        workspaceRoot: tmpDir,
        processLedger: ledger,
        serverUrl: extUrl,
        baseEnv: { ...process.env, OPENCODE_SERVER_PASSWORD: extPass },
      });
      try {
        const probeRes = await extDriver.probe();
        expect(probeRes.status).toBe("ready");
        expect(probeRes.version).toBe("1.19.6-mock");
        expect(probeRes.models.map((m) => m.id)).toContain("openai/gpt-5");

        const extEvents: RunnerEventPayload[] = [];
        extDriver.setEventListener((ev) => extEvents.push(ev));
        await extDriver.startTurn({
          runId: "run_ext",
          threadId: "th_ext",
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: tmpDir,
          prompt: "Hello external",
        });
        await waitForEvent(extEvents, (e) => e.kind === "run.completed");
        const extText = extEvents
          .filter((e) => e.kind === "text.delta")
          .map((e) => String(e.data.delta))
          .join("");
        expect(extText).toContain("ECHO:Hello external");
      } finally {
        await extDriver.shutdown();
      }
    } finally {
      await extHandle.stop();
    }
  });

  it("updates session permissions on resume and fails closed if permission update fails (#1), and refuses to replace session on HTTP 500 even with handoff (#11)", async () => {
    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // Turn 1: full-access -> PERM_ACTION=allow
    const first = await driver.startTurn({
      runId: "run_p1",
      threadId: "th_p",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "First turn",
    });
    await waitForEvent(events, (e) => e.run_id === "run_p1" && e.kind === "run.completed");
    const t1 = events
      .filter((e) => e.run_id === "run_p1" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(t1).toContain("PERM_ACTION=allow");

    // Turn 2: resume SAME session with approval-required -> MUST update permissions to ask (#1)
    await driver.startTurn({
      runId: "run_p2",
      threadId: "th_p",
      nativeThreadId: first.nativeThreadId,
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Second turn restricted",
    });
    await waitForEvent(events, (e) => e.run_id === "run_p2" && e.kind === "run.completed");
    const t2 = events
      .filter((e) => e.run_id === "run_p2" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(t2).toContain("PERM_ACTION=ask");

    // Turn 3: resume session whose PATCH permission fails -> MUST fail closed (#1)
    await expect(
      driver.startTurn({
        runId: "run_p3_fail",
        threadId: "th_p_fail",
        nativeThreadId: "perm_patch_fail_sess",
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Must fail closed",
      }),
    ).rejects.toThrow(/500|permission/i);

    // Turn 4: HTTP 500 on getSession WITH handoff MUST still fail rather than silently replacing session (#11)
    await expect(
      driver.startTurn({
        runId: "run_500_handoff",
        threadId: "th_500_handoff",
        nativeThreadId: "transient_500_sess",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Should not wipe context",
        handoff: {
          reason: "session_lost",
          summary: "Prior context",
          recent_turns: [],
        },
      }),
    ).rejects.toThrow(/500|transient/i);
  });

  it("ignores stale session.idle before prompt acceptance (#4), reconciles turn completion after SSE disconnect (#5), retries respondRequest after 503 (#6), and supports Unicode cwd (#13)", async () => {
    const unicodeCwd = path.join(tmpDir, "проект-тест");
    await fs.mkdir(unicodeCwd, { recursive: true });

    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // 1. Stale idle before prompt accept + Unicode cwd (#4, #13)
    await driver.startTurn({
      runId: "run_stale_idle",
      threadId: "th_stale_idle",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: unicodeCwd,
      prompt: "[SCENARIO:STALE_IDLE_BEFORE_ACCEPT]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_stale_idle" && e.kind === "run.completed");
    const staleText = events
      .filter((e) => e.run_id === "run_stale_idle" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(staleText).toContain("ECHO:[SCENARIO:STALE_IDLE_BEFORE_ACCEPT]");
    expect(staleText).toContain("проект-тест");

    // 2. SSE drop while turn completes -> reconnect reconciliation finalizes run (#5)
    await driver.startTurn({
      runId: "run_sse_drop",
      threadId: "th_sse_drop",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:SSE_DROP_AND_FINISH]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_sse_drop" && e.kind === "run.completed", 5000);

    // 3. Transient 503 on respondRequest keeps pending request intact for retry (#6)
    await driver.startTurn({
      runId: "run_503_retry",
      threadId: "th_503_retry",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:PERMISSION_503_THEN_OK]",
    });
    await waitForEvent(
      events,
      (e) => e.run_id === "run_503_retry" && e.kind === "request.opened" && e.data.native_request_id === "perm_503_1",
    );

    await expect(
      driver.respondRequest({
        requestId: "r_503_1",
        runId: "run_503_retry",
        threadId: "th_503_retry",
        nativeRequestId: "perm_503_1",
        status: "approved",
        response: { decision: "accept" },
      }),
    ).rejects.toThrow(/503/);

    // Second attempt MUST succeed!
    await driver.respondRequest({
      requestId: "r_503_1",
      runId: "run_503_retry",
      threadId: "th_503_retry",
      nativeRequestId: "perm_503_1",
      status: "approved",
      response: { decision: "accept" },
    });
    await waitForEvent(events, (e) => e.run_id === "run_503_retry" && e.kind === "run.completed");
  });

  it("aborts active turns and rejects pending requests on external server during shutdown (#7), avoids duplicating output on global SSE across 2 cwds (#10), and respects empty connected:[] (#19)", async () => {
    const extPass = "ext_shutdown_pw";
    const extHandle = await ledger.spawn(
      process.execPath,
      [MOCK_OPENCODE_SCRIPT, "serve", "--hostname", "127.0.0.1", "--port", "0"],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          OPENCODE_SERVER_PASSWORD: extPass,
          MOCK_OPENCODE_GLOBAL_SSE_ONLY: "1",
          MOCK_OPENCODE_EMPTY_CONNECTED: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    try {
      const extUrl = await new Promise<string>((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error("Timeout waiting for mock server")), 5_000);
        extHandle.child.stdout?.setEncoding("utf8");
        extHandle.child.stdout?.on("data", (chunk: string) => {
          out += chunk;
          const m = /listening on (http:\/\/[^\s]+)/i.exec(out);
          if (m?.[1]) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
      });

      const extDriver = new OpenCodeDriver({
        workspaceRoot: tmpDir,
        processLedger: ledger,
        serverUrl: extUrl,
        baseEnv: { ...process.env, OPENCODE_SERVER_PASSWORD: extPass },
      });
      const events: RunnerEventPayload[] = [];
      extDriver.setEventListener((ev) => events.push(ev));

      // Empty connected: [] -> models must be [] and authStatus NOT authenticated (#19)
      const probeRes = await extDriver.probe();
      expect(probeRes.models).toEqual([]);
      expect(probeRes.authStatus).not.toBe("authenticated");

      // Two active cwds on global SSE fallback MUST NOT duplicate deltas (#10)
      const dirA = path.join(tmpDir, "dirA");
      const dirB = path.join(tmpDir, "dirB");
      await fs.mkdir(dirA, { recursive: true });
      await fs.mkdir(dirB, { recursive: true });

      const [sA, sB] = await Promise.all([
        extDriver.startTurn({
          runId: "run_gA",
          threadId: "th_gA",
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dirA,
          prompt: "Alpha",
        }),
        extDriver.startTurn({
          runId: "run_gB",
          threadId: "th_gB",
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: dirB,
          prompt: "Beta",
        }),
      ]);
      void sA;
      void sB;
      await waitForEvent(events, (e) => e.run_id === "run_gA" && e.kind === "run.completed");
      await waitForEvent(events, (e) => e.run_id === "run_gB" && e.kind === "run.completed");

      const textA = events
        .filter((e) => e.run_id === "run_gA" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join("");
      expect(textA.match(/ECHO:Alpha/g)).toHaveLength(1);

      // Active run with pending permission on external server -> shutdown() MUST reject permission & abort session (#7)
      const live = await extDriver.startTurn({
        runId: "run_ext_shut",
        threadId: "th_ext_shut",
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: dirA,
        prompt: "[SCENARIO:WAIT_FOR_SHUTDOWN]",
      });
      await waitForEvent(
        events,
        (e) => e.run_id === "run_ext_shut" && e.kind === "request.opened",
      );

      await extDriver.shutdown();

      const authHeader = `Basic ${Buffer.from(`opencode:${extPass}`).toString("base64")}`;
      const stateRes = await fetch(`${extUrl}/_test/state`, {
        headers: { authorization: authHeader },
      });
      const stateJson = (await stateRes.json()) as {
        abortedLog: string[];
        rejectedPermsLog: string[];
      };
      expect(stateJson.abortedLog).toContain(live.nativeThreadId);
      expect(stateJson.rejectedPermsLog).toContain(`perm_shutdown_${live.nativeThreadId}`);
    } finally {
      await extHandle.stop();
    }
  });

  it("supports OpenCode 2.x (/api/info, OPENCODE_PASSWORD, /api/event, /api/session, permissions on resume, forms, multi-step usage, redacted tool titles) (#3, #1, #17, #18)", async () => {
    const ocHome = path.join(tmpDir, "opencode-home");
    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_V2_SCRIPT],
      opencodeHome: ocHome,
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();
    // Verify XDG directories were created under OPENCODE_HOME (#9)
    await expect(fs.stat(path.join(ocHome, "data"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(ocHome, "config"))).resolves.toBeDefined();

    const probed = await driver.probe();
    expect(probed.status).toBe("ready");
    expect(probed.version).toBe("2.4.3-mock");
    // Must prefer alias `id` ("gpt-5-fast") over upstream `modelID` ("gpt-5") (#9)
    expect(probed.models.map((m) => m.id)).toEqual(["openai/gpt-5-fast"]);

    // Full v2 turn: reasoning, redacted tool call, permission, form, multi-step usage
    const started = await driver.startTurn({
      runId: "run_v2_full",
      threadId: "th_v2_full",
      model: "openai/gpt-5",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:V2_FULL]",
    });

    const permEv = await waitForEvent(
      events,
      (e) => e.run_id === "run_v2_full" && e.kind === "request.opened" && e.data.kind === "approval",
    );
    expect(permEv.data.native_request_id).toBe("v2_perm_1");
    await driver.respondRequest({
      requestId: "r_v2p",
      runId: "run_v2_full",
      threadId: "th_v2_full",
      nativeRequestId: "v2_perm_1",
      status: "approved",
      response: { decision: "accept" },
    });

    const formEv = await waitForEvent(
      events,
      (e) => e.run_id === "run_v2_full" && e.kind === "request.opened" && e.data.kind === "user_input",
    );
    expect(formEv.data.native_request_id).toBe("v2_form_1");
    await driver.respondRequest({
      requestId: "r_v2f",
      runId: "run_v2_full",
      threadId: "th_v2_full",
      nativeRequestId: "v2_form_1",
      status: "answered",
      response: { answers: { env: "staging" } },
    });

    const completed = await waitForEvent(
      events,
      (e) => e.run_id === "run_v2_full" && e.kind === "run.completed",
    );
    expect(events.some((e) => e.run_id === "run_v2_full" && e.kind === "reasoning.done")).toBe(true);
    const v2ToolItems = events.filter(
      (e) => e.run_id === "run_v2_full" && e.kind === "item.upsert" && e.data.kind === "tool_call",
    );
    expect(v2ToolItems.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(v2ToolItems)).not.toContain("v2_secret_123");

    const v2Text = events
      .filter((e) => e.run_id === "run_v2_full" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(v2Text).toContain("V2_OK PERM=once");
    expect(v2Text).toContain('"env":"staging"');
    expect(v2Text).toContain("EFFECT=allow");

    // Multi-step usage summed across step_1 (40/15/r5/c10) + step_2 (20/10/r3/c5) = 60/25/r8/c15 (total 108)
    expect(completed.data.usage).toEqual({
      input_tokens: 60,
      output_tokens: 25,
      cached_input_tokens: 15,
      reasoning_tokens: 8,
      total_tokens: 108,
    });

    // Resume v2 session with approval-required -> PATCH /api/session/{id} MUST update permissions to ask (#1)!
    await driver.startTurn({
      runId: "run_v2_resume",
      threadId: "th_v2_full",
      nativeThreadId: started.nativeThreadId,
      model: "openai/gpt-5",
      runtimeMode: "approval-required",
      interactionMode: "plan",
      cwd: tmpDir,
      prompt: "Restricted v2 turn",
    });
    await waitForEvent(events, (e) => e.run_id === "run_v2_resume" && e.kind === "run.completed");
    const resumedText = events
      .filter((e) => e.run_id === "run_v2_resume" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(resumedText).toContain("AGENT=plan");
    expect(resumedText).toContain("EFFECT=ask");
  });

  it("enforces HTTP timeout across response body reads (#12)", async () => {
    const slowServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"healthy":');
      // Intentionally stall before completing body
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    const addr = slowServer.address();
    if (!addr || typeof addr === "string") throw new Error("Unexpected addr");
    try {
      const client = new OpenCodeClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requestTimeoutMs: 250,
      });
      await expect(client.health()).rejects.toThrow(/timed out|abort/i);
    } finally {
      slowServer.closeAllConnections();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });

  it("fails closed when v1 PATCH /session/{id} returns HTTP 200 with stale permissions and never calls promptAsync (#1)", async () => {
    const extPass = "perm_verify_pw";
    const extHandle = await ledger.spawn(
      process.execPath,
      [MOCK_OPENCODE_SCRIPT, "serve", "--hostname", "127.0.0.1", "--port", "0"],
      {
        cwd: tmpDir,
        env: { ...process.env, OPENCODE_SERVER_PASSWORD: extPass },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      const extUrl = await new Promise<string>((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error("Timeout")), 5_000);
        extHandle.child.stdout?.setEncoding("utf8");
        extHandle.child.stdout?.on("data", (c: string) => {
          out += c;
          const m = /listening on (http:\/\/[^\s]+)/i.exec(out);
          if (m?.[1]) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
      });

      const extDriver = new OpenCodeDriver({
        workspaceRoot: tmpDir,
        processLedger: ledger,
        serverUrl: extUrl,
        baseEnv: { ...process.env, OPENCODE_SERVER_PASSWORD: extPass },
      });
      try {
        await expect(
          extDriver.startTurn({
            runId: "run_stale_200",
            threadId: "th_stale_200",
            nativeThreadId: "perm_patch_ignored_200_sess",
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: tmpDir,
            prompt: "Must not run with stale allow *",
          }),
        ).rejects.toThrow(/permission|fail-closed/i);

        const authHeader = `Basic ${Buffer.from(`opencode:${extPass}`).toString("base64")}`;
        const stateRes = await fetch(`${extUrl}/_test/state`, {
          headers: { authorization: authHeader },
        });
        const state = (await stateRes.json()) as { promptCalledSessions: string[] };
        expect(state.promptCalledSessions).not.toContain("perm_patch_ignored_200_sess");
      } finally {
        await extDriver.shutdown();
      }
    } finally {
      await extHandle.stop();
    }
  });

  it("includes .env / .env.* ask rules in v2 restricted mode (#3), maps v2 acceptForSession to 'once' (#2), separates v2 blocks by (assistantMessageID, ordinal) (#7), and coerces v2 form scalar types (#8)", async () => {
    // Verify v2 restricted-mode rules include .env / .env.* / **/.env / **/.env.* AFTER read:* allow (#3)
    const restricted = buildV2PermissionRules("approval-required", "default");
    const readWildIdx = restricted.findIndex((r) => r.action === "read" && r.resource === "*" && r.effect === "allow");
    const envAskIdx = restricted.findIndex((r) => r.action === "read" && r.resource === "*.env" && r.effect === "ask");
    const envStarAskIdx = restricted.findIndex((r) => r.action === "read" && r.resource === "*.env.*" && r.effect === "ask");
    const deepEnvAskIdx = restricted.findIndex((r) => r.action === "read" && r.resource === "**/.env" && r.effect === "ask");
    const deepEnvStarAskIdx = restricted.findIndex((r) => r.action === "read" && r.resource === "**/.env.*" && r.effect === "ask");
    expect(readWildIdx).toBeGreaterThanOrEqual(0);
    expect(envAskIdx).toBeGreaterThan(readWildIdx);
    expect(envStarAskIdx).toBeGreaterThan(readWildIdx);
    expect(deepEnvAskIdx).toBeGreaterThan(readWildIdx);
    expect(deepEnvStarAskIdx).toBeGreaterThan(readWildIdx);

    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_V2_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_v2_blocks",
      threadId: "th_v2_blocks",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:V2_MULTI_BLOCKS_AND_TYPED_FORM]",
    });

    await waitForEvent(
      events,
      (e) => e.run_id === "run_v2_blocks" && e.kind === "request.opened" && e.data.native_request_id === "v2_perm_session_scope",
    );
    // acceptForSession on v2 MUST NOT send project-persisted "always" (#2)
    await driver.respondRequest({
      requestId: "r_v2s",
      runId: "run_v2_blocks",
      threadId: "th_v2_blocks",
      nativeRequestId: "v2_perm_session_scope",
      status: "approved",
      response: { decision: "acceptForSession" },
    });

    await waitForEvent(
      events,
      (e) => e.run_id === "run_v2_blocks" && e.kind === "request.opened" && e.data.native_request_id === "v2_typed_form_1",
    );
    // Typed scalar coercion: boolean, integer, number, multiselect (#8)
    await driver.respondRequest({
      requestId: "r_v2t",
      runId: "run_v2_blocks",
      threadId: "th_v2_blocks",
      nativeRequestId: "v2_typed_form_1",
      status: "answered",
      response: {
        answers: {
          confirm: "true",
          retries: "42",
          ratio: "3.14",
          tags: ["alpha", "beta"],
        },
      },
    });

    await waitForEvent(events, (e) => e.run_id === "run_v2_blocks" && e.kind === "run.completed");

    // Two distinct reasoning.done events (am_1:0 and am_2:0) (#7)
    const reasoningDones = events.filter(
      (e) => e.run_id === "run_v2_blocks" && e.kind === "reasoning.done",
    );
    expect(reasoningDones).toHaveLength(2);
    expect(reasoningDones[0]!.data.native_item_id).toBe("am_1:0");
    expect(reasoningDones[1]!.data.native_item_id).toBe("am_2:0");

    // Text must NOT duplicate "Second" (#7) and must confirm PERM=once (#2) and native JSON types (#8)
    const fullText = events
      .filter((e) => e.run_id === "run_v2_blocks" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(fullText.startsWith("FirstSecond|")).toBe(true);
    expect(fullText.match(/Second/g)).toHaveLength(1);
    expect(fullText).toContain("PERM=once");
    expect(fullText).toContain('"confirm":true');
    expect(fullText).toContain('"retries":42');
    expect(fullText).toContain('"ratio":3.14');
    expect(fullText).toContain('"tags":["alpha","beta"]');
  });

  it("handles v1 reconnect reconciliation with per-directory status, keeps 'retry' active, detects missed error as run.failed (#4), runs shutdown abort concurrently with slow reject (#6), and cleans SSE abort listeners (#10)", async () => {
    const extPass = "reconcile_pw";
    const extHandle = await ledger.spawn(
      process.execPath,
      [MOCK_OPENCODE_SCRIPT, "serve", "--hostname", "127.0.0.1", "--port", "0"],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          OPENCODE_SERVER_PASSWORD: extPass,
          MOCK_OPENCODE_GLOBAL_SSE_ONLY: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      const extUrl = await new Promise<string>((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error("Timeout")), 5_000);
        extHandle.child.stdout?.setEncoding("utf8");
        extHandle.child.stdout?.on("data", (c: string) => {
          out += c;
          const m = /listening on (http:\/\/[^\s]+)/i.exec(out);
          if (m?.[1]) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
      });

      const subDir = path.join(tmpDir, "project-dir");
      await fs.mkdir(subDir, { recursive: true });

      const extDriver = new OpenCodeDriver({
        workspaceRoot: tmpDir,
        processLedger: ledger,
        serverUrl: extUrl,
        baseEnv: { ...process.env, OPENCODE_SERVER_PASSWORD: extPass },
      });
      const events: RunnerEventPayload[] = [];
      extDriver.setEventListener((ev) => events.push(ev));

      // 1. SSE drop during retry -> MUST NOT complete on retry, then detects missed error via getSessionMessages -> run.failed (#4)
      await extDriver.startTurn({
        runId: "run_retry_err",
        threadId: "th_retry_err",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: subDir,
        prompt: "[SCENARIO:SSE_DROP_RETRY_THEN_ERROR]",
      });

      const failed = await waitForEvent(
        events,
        (e) => e.run_id === "run_retry_err" && e.kind === "run.failed",
        5000,
      );
      expect(String(failed.data.error_message)).toContain("Upstream 502 error");
      expect(events.some((e) => e.run_id === "run_retry_err" && e.kind === "run.completed")).toBe(
        false,
      );

      // Verify /session/status was queried WITH subDir (per-directory!) even when on global SSE (#4)
      const authHeader = `Basic ${Buffer.from(`opencode:${extPass}`).toString("base64")}`;
      const state1 = (await (
        await fetch(`${extUrl}/_test/state`, { headers: { authorization: authHeader } })
      ).json()) as { statusQueryDirs: string[] };
      expect(state1.statusQueryDirs).toContain(subDir);

      // 2. Slow permission reject during shutdown() MUST NOT starve abortSession (#6)
      const slowShut = await extDriver.startTurn({
        runId: "run_slow_shut",
        threadId: "th_slow_shut",
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: subDir,
        prompt: "[SCENARIO:SLOW_REJECT_SHUTDOWN]",
      });
      await waitForEvent(
        events,
        (e) => e.run_id === "run_slow_shut" && e.kind === "request.opened",
      );

      await extDriver.shutdown();

      const state2 = (await (
        await fetch(`${extUrl}/_test/state`, { headers: { authorization: authHeader } })
      ).json()) as { abortedLog: string[] };
      expect(state2.abortedLog).toContain(slowShut.nativeThreadId);
    } finally {
      await extHandle.stop();
    }

    // 3. SSE reconnect must not leak abort listeners onto caller signal (#10)
    let sseConnections = 0;
    const dropServer = http.createServer((_req, res) => {
      sseConnections += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"server.connected","properties":{}}\n\n');
      if (sseConnections < 4) {
        setTimeout(() => res.end(), 15);
      }
    });
    await new Promise<void>((resolve) => dropServer.listen(0, "127.0.0.1", resolve));
    const dropAddr = dropServer.address();
    if (!dropAddr || typeof dropAddr === "string") throw new Error("Unexpected addr");
    try {
      const client = new OpenCodeClient({
        baseUrl: `http://127.0.0.1:${dropAddr.port}`,
        reconnectDelayMs: 50,
      });
      const callerAc = new AbortController();
      const sub = client.subscribeEvents(undefined, callerAc.signal, () => {}, {
        shouldReconnect: () => sseConnections < 4,
      });
      await sub.ready;
      // Wait for 4 connections (3 reconnects)
      const start = Date.now();
      while (sseConnections < 4 && Date.now() - start < 3000) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(sseConnections).toBeGreaterThanOrEqual(4);
      // Verify BOTH caller signal AND internalAbort.signal do not accumulate listeners across reconnects!
      expect(getEventListeners(callerAc.signal, "abort").length).toBeLessThanOrEqual(1);
      expect(sub.internalSignal).toBeDefined();
      expect(getEventListeners(sub.internalSignal!, "abort").length).toBeLessThanOrEqual(1);
      sub.close();
      await sub.done;
      expect(getEventListeners(callerAc.signal, "abort").length).toBe(0);
      expect(getEventListeners(sub.internalSignal!, "abort").length).toBe(0);
    } finally {
      dropServer.closeAllConnections();
      await new Promise<void>((resolve) => dropServer.close(() => resolve()));
    }
  });

  it("handles v2 reconciliation with type=assistant + idle.outcome, multi-assistant backfill, unanswered second prompt, partial part rejection, usage dedup, OpenRouter slash model ID, and strict v2 form scalar validation", async () => {
    const http = await import("node:http");
    let mode:
      | "v2_idle_ok"
      | "unanswered_second"
      | "partial_no_finish"
      | "v1_usage_dedup" = "v2_idle_ok";
    let sseCount = 0;

    const customServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.4.3" }));
        return;
      }
      if (url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "anthropic/claude-sonnet-4.5",
                modelID: "anthropic/claude-sonnet-4.5",
                providerID: "openrouter",
                name: "Sonnet via OpenRouter",
                enabled: true,
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === "/api/session" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "sess_rec" }));
        return;
      }
      if (url.pathname === "/api/session/active") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (url.pathname === "/api/permission" || url.pathname === "/api/form") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (url.pathname === "/api/session/sess_rec/message" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        if (mode === "v2_idle_ok") {
          res.end(
            JSON.stringify({
              data: [
                { id: "u1", type: "user", content: [{ type: "text", text: "Hi" }] },
                {
                  id: "a1",
                  type: "assistant",
                  blocks: [{ type: "text", ordinal: 0, text: "Part1-" }],
                },
                {
                  id: "a2",
                  type: "assistant",
                  blocks: [{ type: "text", ordinal: 0, text: "Part2" }],
                },
                { id: "idle1", type: "idle", outcome: "succeeded" },
              ],
            }),
          );
          return;
        }
        if (mode === "unanswered_second") {
          res.end(
            JSON.stringify({
              data: [
                { id: "u1", type: "user", content: [{ type: "text", text: "First" }] },
                {
                  id: "a1",
                  type: "assistant",
                  blocks: [{ type: "text", ordinal: 0, text: "OldAnswer" }],
                },
                { id: "idle1", type: "idle", outcome: "succeeded" },
                { id: "u2", type: "user", content: [{ type: "text", text: "Second unanswered" }] },
              ],
            }),
          );
          return;
        }
        if (mode === "partial_no_finish") {
          res.end(
            JSON.stringify({
              data: [
                {
                  info: { id: "a_partial", role: "assistant" },
                  parts: [{ id: "p1", type: "text", text: "Partial text only" }],
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            data: [
              {
                info: {
                  id: "a_dedup",
                  role: "assistant",
                  finish: "stop",
                  tokens: { input: 4, output: 6 },
                },
                parts: [{ id: "p_dedup", type: "text", text: "Ten tokens" }],
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === "/api/session/sess_rec/prompt" && req.method === "POST") {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      if (url.pathname === "/api/event") {
        sseCount += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"server.connected","properties":{}}\n\n');
        if (sseCount === 1) {
          // Drop first SSE stream after prompt is accepted so reconnect triggers reconciliation
          setTimeout(() => res.end(), 60);
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => customServer.listen(0, "127.0.0.1", resolve));
    const addr = customServer.address();
    if (!addr || typeof addr === "string") throw new Error("Unexpected addr");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. OpenRouter model with slash preserves provider prefix!
      const v2Client = new OpenCodeClient({ baseUrl, apiVersion: "v2" });
      const models = await v2Client.listModels();
      expect(models.map((m) => m.id)).toContain("openrouter/anthropic/claude-sonnet-4.5");

      const makeDriver = () =>
        new OpenCodeDriver({
          workspaceRoot: tmpDir,
          processLedger: ledger,
          serverUrl: baseUrl,
        });

      // 2. V2 reconciliation with type="assistant" (2 messages) + type="idle" (outcome="succeeded")
      let d = makeDriver();
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));
      await d.startTurn({
        runId: "r_v2_rec",
        threadId: "t_v2_rec",
        cwd: tmpDir,
        prompt: "hi",
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      await waitForEvent(
        events,
        (e) => e.run_id === "r_v2_rec" && e.kind === "run.completed",
      );
      const v2Text = events
        .filter((e) => e.run_id === "r_v2_rec" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join("");
      expect(v2Text).toBe("Part1-Part2");
      await d.shutdown();

      // 3. Unanswered second prompt must NOT replay OldAnswer or complete!
      mode = "unanswered_second";
      sseCount = 0;
      d = makeDriver();
      const events2: RunnerEventPayload[] = [];
      d.setEventListener((e) => events2.push(e));
      await d.startTurn({
        runId: "r_unans",
        threadId: "t_unans",
        cwd: tmpDir,
        prompt: "Second unanswered",
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      await waitForEvent(
        events2,
        (e) => e.run_id === "r_unans" && e.kind === "run.failed",
      );
      expect(
        events2.some(
          (e) =>
            e.run_id === "r_unans" &&
            e.kind === "text.delta" &&
            String(e.data.delta).includes("OldAnswer"),
        ),
      ).toBe(false);
      await d.shutdown();

      // 4. Partial text part with NO finish/completed metadata must NOT emit run.completed!
      mode = "partial_no_finish";
      sseCount = 0;
      d = makeDriver();
      const events3: RunnerEventPayload[] = [];
      d.setEventListener((e) => events3.push(e));
      await d.startTurn({
        runId: "r_partial",
        threadId: "t_partial",
        cwd: tmpDir,
        prompt: "partial",
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      await waitForEvent(
        events3,
        (e) => e.run_id === "r_partial" && e.kind === "run.failed",
      );
      const partialFail = events3.find((e) => e.run_id === "r_partial" && e.kind === "run.failed");
      expect(partialFail?.data.error_code).toBe("opencode_reconnect_unconfirmed");
      await d.shutdown();

      // 5. Usage key deduplication: live v1 streaming key `a_dedup` + reconciliation key `a_dedup` = 10 tokens (not 20!)
      mode = "v1_usage_dedup";
      sseCount = 0;
      d = makeDriver();
      const events4: RunnerEventPayload[] = [];
      d.setEventListener((e) => events4.push(e));
      await d.startTurn({
        runId: "r_dedup",
        threadId: "t_dedup",
        cwd: tmpDir,
        prompt: "dedup",
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      // Pre-seed live streaming usage under bare message ID `a_dedup` before reconnect reconciles
      const activeTurn = (
        d as unknown as {
          activeTurnsByRunId: Map<string, { usageByKey: Map<string, { input_tokens: number; output_tokens: number; total_tokens: number }> }>;
        }
      ).activeTurnsByRunId.get("r_dedup");
      activeTurn?.usageByKey.set("a_dedup", {
        input_tokens: 4,
        output_tokens: 6,
        total_tokens: 10,
      });
      await waitForEvent(
        events4,
        (e) => e.run_id === "r_dedup" && e.kind === "run.completed",
      );
      const comp4 = events4.find((e) => e.run_id === "r_dedup" && e.kind === "run.completed");
      expect((comp4?.data.usage as { total_tokens?: number } | undefined)?.total_tokens).toBe(10);

      // 6. Invalid scalar coercion on v2 form field ("2.5" for integer) MUST reject rather than silently drop!
      const badFormKey = "r_form\u0000form_bad";
      (
        d as unknown as {
          pendingRequests: Map<string, Record<string, unknown>>;
        }
      ).pendingRequests.set(badFormKey, {
        key: badFormKey,
        runId: "r_form",
        threadId: "t_form",
        nativeRequestId: "form_bad",
        sessionId: "sess_rec",
        cwd: tmpDir,
        kind: "user_input",
        source: "v2_form",
        inFlight: false,
        questions: [
          {
            id: "retries",
            header: "Retries",
            question: "Retries",
            options: [],
            multiSelect: false,
            multi_select: false,
            fieldType: "integer",
          },
        ],
      });
      await expect(
        d.respondRequest({
          requestId: "req_form_bad",
          runId: "r_form",
          threadId: "t_form",
          nativeRequestId: "form_bad",
          status: "answered",
          response: { answers: { retries: "2.5" } },
        }),
      ).rejects.toThrow(/Invalid integer value/);
      // Pending request remains available and not inFlight so user can retry with a valid integer!
      const stillPending = (
        d as unknown as { pendingRequests: Map<string, { inFlight: boolean }> }
      ).pendingRequests.get(badFormKey);
      expect(stillPending).toBeDefined();
      expect(stillPending?.inFlight).toBe(false);

      await d.shutdown();
    } finally {
      customServer.closeAllConnections();
      await new Promise<void>((resolve) => customServer.close(() => resolve()));
    }
  });

  it("registers per-turn mcp_url + bmrt_ on OpenCode v1/v2 and disconnects MCP on turn completion without leaking tokens into env", async () => {
    for (const apiMode of ["v1", "v2"] as const) {
      const mcpRegistrations: Array<{ path: string; body: unknown }> = [];
      const mcpDisconnects: string[] = [];
      const sseClients = new Set<http.ServerResponse>();

      const srv = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = url.pathname;
        let rawBody = "";
        for await (const chunk of req) {
          rawBody += chunk.toString("utf8");
        }
        const body = rawBody ? JSON.parse(rawBody) : undefined;

        if (apiMode === "v2" && req.method === "GET" && pathname === "/api/info") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ version: "2.0.0-mock" }));
          return;
        }
        if (apiMode === "v1" && req.method === "GET" && pathname === "/global/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ healthy: true, version: "1.3.0-mock" }));
          return;
        }
        if (pathname === "/api/info" || pathname === "/global/health") {
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.method === "GET" && (pathname === "/api/event" || pathname === "/event")) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.write(": connected\n\n");
          sseClients.add(res);
          req.on("close", () => sseClients.delete(res));
          return;
        }
        if (req.method === "POST" && (pathname === "/mcp" || pathname === "/api/mcp")) {
          mcpRegistrations.push({ path: pathname, body });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (
          req.method === "POST" &&
          (pathname === "/mcp/bettermost/disconnect" ||
            pathname === "/api/mcp/bettermost/disconnect")
        ) {
          mcpDisconnects.push(pathname);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === "POST" && (pathname === "/session" || pathname === "/api/session")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              apiMode === "v2"
                ? { data: { id: "sess_mcp_v2" } }
                : { id: "sess_mcp_v1", directory: tmpDir },
            ),
          );
          return;
        }
        if (
          req.method === "POST" &&
          (pathname === "/session/sess_mcp_v1/prompt_async" ||
            pathname === "/api/session/sess_mcp_v2/prompt")
        ) {
          res.writeHead(204);
          res.end();
          setTimeout(() => {
            for (const client of sseClients) {
              if (apiMode === "v2") {
                client.write(
                  `data: ${JSON.stringify({
                    type: "message.text.delta",
                    properties: { sessionID: "sess_mcp_v2", assistantMessageID: "a1", ordinal: 0, delta: "ok-v2" },
                  })}\n\n`,
                );
                client.write(
                  `data: ${JSON.stringify({
                    type: "session.idle",
                    properties: { sessionID: "sess_mcp_v2", outcome: "completed" },
                  })}\n\n`,
                );
              } else {
                client.write(
                  `data: ${JSON.stringify({
                    type: "session.status",
                    properties: { sessionID: "sess_mcp_v1", status: { type: "idle" } },
                  })}\n\n`,
                );
              }
            }
          }, 20);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      const port = (srv.address() as { port: number }).port;

      const ledger = await ProcessLedger.create({ stateDir: path.join(tmpDir, `state-mcp-${apiMode}`) });
      const d = new OpenCodeDriver({
        workspaceRoot: tmpDir,
        processLedger: ledger,
        serverUrl: `http://127.0.0.1:${port}`,
        baseEnv: {
          PATH: process.env.PATH,
          BETTERMOST_RUNNER_TOKEN: "bmr_top_secret_must_never_leak_opencode",
        },
      });
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));

      try {
        const token = `bmrt_opencode_${apiMode}.signature1234567890`;
        const mcpUrl = "https://chat.example.com/api/v4/harness/mcp";
        await d.startTurn({
          runId: `run_oc_mcp_${apiMode}`,
          threadId: `th_oc_mcp_${apiMode}`,
          cwd: tmpDir,
          prompt: "Use MCP",
          runtimeMode: "full-access",
          interactionMode: "default",
          mcp: { url: mcpUrl, bearerToken: token, serverName: "bettermost" },
        });
        await waitForEvent(
          events,
          (e) => e.run_id === `run_oc_mcp_${apiMode}` && e.kind === "run.completed",
        );

        // Wait briefly for fire-and-forget disconnectMcpServer to hit the server
        const deadline = Date.now() + 2_000;
        while (mcpDisconnects.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }

        expect(mcpRegistrations).toHaveLength(1);
        expect(mcpRegistrations[0]).toEqual({
          path: apiMode === "v2" ? "/api/mcp" : "/mcp",
          body: {
            name: "bettermost",
            config: {
              type: "remote",
              url: mcpUrl,
              headers: { Authorization: `Bearer ${token}` },
              enabled: true,
            },
          },
        });
        expect(mcpDisconnects).toEqual([
          apiMode === "v2" ? "/api/mcp/bettermost/disconnect" : "/mcp/bettermost/disconnect",
        ]);
      } finally {
        await d.shutdown();
        srv.closeAllConnections();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });

  it("maps acceptForSession to 'once' on both OpenCode 1.x and 2.x (including auto-approved follow-ups) while reserving 'always' for acceptAlways", async () => {
    const baseReq = {
      requestId: "req_1",
      runId: "run_1",
      threadId: "th_1",
      nativeRequestId: "perm_1",
      status: "approved" as const,
    };
    expect(mapApprovalReply({ ...baseReq, response: { decision: "accept" } }, "v1")).toBe("once");
    expect(mapApprovalReply({ ...baseReq, response: { decision: "acceptForSession" } }, "v1")).toBe("once");
    expect(mapApprovalReply({ ...baseReq, response: { decision: "acceptAlways" } }, "v1")).toBe("always");
    expect(mapApprovalReply({ ...baseReq, response: { decision: "acceptForSession" } }, "v2")).toBe("once");
    expect(mapApprovalReply({ ...baseReq, response: { decision: "acceptAlways" } }, "v2")).toBe("always");
    expect(
      mapApprovalReply({ ...baseReq, status: "rejected", response: { decision: "decline" } }, "v1"),
    ).toBe("reject");

    // End-to-end verification on v1: acceptForSession sends "once" on initial AND auto-approved follow-up permission,
    // while acceptAlways sends "always" on both.
    const receivedReplies: Array<{ id: string; reply: string }> = [];
    const sseClients = new Set<http.ServerResponse>();
    let sessSeq = 0;

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let rawBody = "";
      for await (const chunk of req) rawBody += chunk.toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>v1</html>");
        return;
      }
      if (url.pathname === "/global/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ healthy: true, version: "1.19.6" }));
        return;
      }
      if (url.pathname === "/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"server.connected","properties":{}}\n\n');
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname === "/session" && req.method === "POST") {
        const id = `sess_perm_${++sessSeq}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, directory: tmpDir }));
        return;
      }
      const promptMatch = /^\/session\/([^/]+)\/prompt_async$/.exec(url.pathname);
      if (promptMatch && req.method === "POST") {
        const sid = promptMatch[1]!;
        res.writeHead(204);
        res.end();
        setTimeout(() => {
          for (const c of sseClients) {
            c.write(
              `data: ${JSON.stringify({
                type: "permission.asked",
                properties: { id: `${sid}_p1`, sessionID: sid, permission: "bash", patterns: ["ls"] },
              })}\n\n`,
            );
          }
        }, 10);
        return;
      }
      const permMatch = /^\/permission\/([^/]+)\/reply$/.exec(url.pathname);
      if (permMatch && req.method === "POST") {
        const pid = permMatch[1]!;
        receivedReplies.push({ id: pid, reply: String(body.reply ?? "") });
        res.writeHead(204);
        res.end();
        const sid = pid.replace(/_p[12]$/, "");
        if (pid.endsWith("_p1")) {
          // Trigger a second permission in the same turn to verify autoApproveReply!
          setTimeout(() => {
            for (const c of sseClients) {
              c.write(
                `data: ${JSON.stringify({
                  type: "permission.asked",
                  properties: { id: `${sid}_p2`, sessionID: sid, permission: "bash", patterns: ["pwd"] },
                })}\n\n`,
              );
            }
          }, 10);
        } else {
          setTimeout(() => {
            for (const c of sseClients) {
              c.write(
                `data: ${JSON.stringify({
                  type: "session.idle",
                  properties: { sessionID: sid },
                })}\n\n`,
              );
            }
          }, 10);
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const d = new OpenCodeDriver({
      workspaceRoot: tmpDir,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${port}`,
    });
    const events: RunnerEventPayload[] = [];
    d.setEventListener((e) => events.push(e));

    try {
      // Turn 1: acceptForSession -> BOTH p1 and auto-approved p2 must send "once"
      await d.startTurn({
        runId: "run_perm_sess",
        threadId: "th_perm_sess",
        cwd: tmpDir,
        prompt: "run bash",
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      await waitForEvent(
        events,
        (e) => e.run_id === "run_perm_sess" && e.kind === "request.opened",
      );
      await d.respondRequest({
        requestId: "r_ps1",
        runId: "run_perm_sess",
        threadId: "th_perm_sess",
        nativeRequestId: "sess_perm_1_p1",
        status: "approved",
        response: { decision: "acceptForSession" },
      });
      await waitForEvent(
        events,
        (e) => e.run_id === "run_perm_sess" && e.kind === "run.completed",
      );

      // Turn 2: acceptAlways -> BOTH p1 and auto-approved p2 must send "always"
      await d.startTurn({
        runId: "run_perm_always",
        threadId: "th_perm_always",
        cwd: tmpDir,
        prompt: "run bash always",
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      await waitForEvent(
        events,
        (e) => e.run_id === "run_perm_always" && e.kind === "request.opened",
      );
      await d.respondRequest({
        requestId: "r_pa1",
        runId: "run_perm_always",
        threadId: "th_perm_always",
        nativeRequestId: "sess_perm_2_p1",
        status: "approved",
        response: { decision: "acceptAlways" },
      });
      await waitForEvent(
        events,
        (e) => e.run_id === "run_perm_always" && e.kind === "run.completed",
      );

      expect(receivedReplies).toEqual([
        { id: "sess_perm_1_p1", reply: "once" },
        { id: "sess_perm_1_p2", reply: "once" },
        { id: "sess_perm_2_p1", reply: "always" },
        { id: "sess_perm_2_p2", reply: "always" },
      ]);
    } finally {
      await d.shutdown();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("does not cache empty cold-start model.list, refreshes context windows & variants on model.updated, awaits refresh before settling, and surfaces live context usage during a running turn", async () => {
    const modelRequests: Array<string | null> = [];
    const sseClients = new Set<http.ServerResponse>();
    let modelListPhase: "empty" | "partial" | "full" = "empty";
    let delayFullCatalogMs = 0;

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.5.0" }));
        return;
      }
      if (url.pathname === "/api/model") {
        modelRequests.push(url.searchParams.get("location[directory]"));
        const respond = () => {
          res.writeHead(200, { "content-type": "application/json" });
          if (modelListPhase === "empty") {
            res.end(JSON.stringify({ location: { directory: tmpDir }, data: [] }));
            return;
          }
          if (modelListPhase === "partial") {
            res.end(
              JSON.stringify({
                location: { directory: tmpDir },
                data: [
                  {
                    id: "other-model",
                    providerID: "openai",
                    name: "Other",
                    enabled: true,
                    limit: { context: 64_000 },
                  },
                ],
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              location: { directory: tmpDir },
              data: [
                {
                  id: "big-pickle",
                  providerID: "openai",
                  name: "Big Pickle",
                  enabled: true,
                  limit: { input: 160_000, context: 200_000 },
                  variants: [{ id: "low" }, { id: "high" }],
                },
              ],
            }),
          );
        };
        if (delayFullCatalogMs > 0 && modelListPhase === "full") {
          setTimeout(respond, delayFullCatalogMs);
        } else {
          respond();
        }
        return;
      }
      if (url.pathname === "/api/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"server.connected","data":{}}\n\n');
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname === "/api/session" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "sess_cold" } }));
        return;
      }
      if (url.pathname === "/api/session/sess_cold/prompt" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "inbox_cold" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const liveUsages: OpenCodeContextUsageUpdate[] = [];
    const d = new OpenCodeDriver({
      workspaceRoot: tmpDir,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${port}`,
      onContextUsage: (u) => liveUsages.push(u),
    });
    const events: RunnerEventPayload[] = [];
    d.setEventListener((e) => events.push(e));

    try {
      // 1. Cold-start probe gets empty model list -> must NOT poison cache
      const coldProbe = await d.probe();
      expect(coldProbe.models).toEqual([]);
      expect(d.getModelContextWindow("openai/big-pickle", tmpDir)).toBeUndefined();

      // Switch server to partial catalog for startTurn refresh
      modelListPhase = "partial";
      await d.startTurn({
        runId: "run_cold",
        threadId: "th_cold",
        model: "openai/big-pickle",
        cwd: tmpDir,
        prompt: "hi",
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      // Wait with a deadline for startTurn's initial refresh to read partial catalog
      const partialDeadline = Date.now() + 2_000;
      while (
        d.getModelContextWindow("openai/other-model", tmpDir) !== 64_000 &&
        Date.now() < partialDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(d.getModelContextWindow("openai/other-model", tmpDir)).toBe(64_000);
      expect(d.getModelContextWindow("openai/big-pickle", tmpDir)).toBeUndefined();

      // Emit step tokens while turn is still running -> live context usage must fire immediately!
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "session.step.ended",
            data: {
              sessionID: "sess_cold",
              id: "step_1",
              tokens: { input: 1200, output: 40, reasoning: 10, cache: { read: 300, write: 0 } },
            },
          })}\n\n`,
        );
      }

      const liveDeadline = Date.now() + 2_000;
      while (liveUsages.length === 0 && Date.now() < liveDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(liveUsages.length).toBeGreaterThanOrEqual(1);
      expect(liveUsages[0]!.usage.used_tokens).toBe(1540);
      expect(liveUsages[0]!.usage.input_tokens).toBe(1500);
      expect(liveUsages[0]!.usage.cached_input_tokens).toBe(300);
      expect(liveUsages[0]!.usage.output_tokens).toBe(40);
      expect(liveUsages[0]!.usage.reasoning_tokens).toBe(10);
      expect(liveUsages[0]!.usage.max_tokens).toBeNull();
      expect(d.getRunContextUsage("run_cold")?.used_tokens).toBe(1540);

      // Unrelated directory model.updated must NOT trigger an additional /api/model fetch
      const reqCountBeforeUnrelated = modelRequests.length;
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "model.updated",
            location: { directory: "/work/unrelated-dir" },
            data: {},
          })}\n\n`,
        );
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(modelRequests.length).toBe(reqCountBeforeUnrelated);

      // Now switch server to full catalog with slight delay, emit model.updated for tmpDir,
      // and immediately emit session.execution.succeeded — driver MUST wait for the refresh before settling!
      modelListPhase = "full";
      delayFullCatalogMs = 60;
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "model.updated",
            location: { directory: tmpDir },
            data: {},
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.execution.succeeded",
            data: { sessionID: "sess_cold" },
          })}\n\n`,
        );
      }

      const completed = await waitForEvent(
        events,
        (e) => e.run_id === "run_cold" && e.kind === "run.completed",
      );
      expect(d.getModelContextWindow("openai/big-pickle", tmpDir)).toBe(160_000);
      expect([...(d.getModelVariants("openai/big-pickle", tmpDir) ?? [])]).toEqual(["low", "high"]);
      expect(
        (completed.data.context_usage as { max_tokens?: number | null } | undefined)?.max_tokens,
      ).toBe(160_000);
      expect(liveUsages.some((u) => u.usage.max_tokens === 160_000)).toBe(true);
    } finally {
      await d.shutdown();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("enforces minItems/minChoices on v2 multiselect forms and reports form delivery failures cleanly", async () => {
    // Pure unit checks for normalizeV2FormFields & mapFormAnswersToRecord
    const fields = normalizeV2FormFields([
      {
        key: "single_min",
        type: "multiselect",
        title: "At least one",
        minItems: 1,
        options: [
          { label: "A", value: "a" },
          { label: "B", value: "b" },
        ],
      },
      {
        key: "pair",
        type: "multiselect",
        title: "Pick two",
        minChoices: 2,
        options: [
          { label: "Red", value: "red" },
          { label: "Green", value: "green" },
          { label: "Blue", value: "blue" },
        ],
      },
    ]);
    expect(fields[0]).toMatchObject({ id: "single_min", multiSelect: true, required: true });
    expect(fields[0]!.minSelections).toBeUndefined();
    expect(fields[1]).toMatchObject({
      id: "pair",
      multiSelect: true,
      required: true,
      minSelections: 2,
      min_selections: 2,
    });

    expect(() =>
      mapFormAnswersToRecord({ answers: { single_min: ["a"], pair: ["red"] } }, fields),
    ).toThrow(/at least 2 selections/i);
    expect(
      mapFormAnswersToRecord({ answers: { single_min: ["a"], pair: ["Red", "Blue"] } }, fields),
    ).toEqual({ single_min: ["a"], pair: ["red", "blue"] });

    // Live v2 server: test minChoices validation + 500 retryable delivery error + 404 terminal delivery error
    const sseClients = new Set<http.ServerResponse>();
    let formReplyMode: "500" | "404" | "ok" = "500";
    let receivedFormAnswer: unknown;

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let rawBody = "";
      for await (const chunk of req) rawBody += chunk.toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.5.0" }));
        return;
      }
      if (url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (url.pathname === "/api/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"server.connected","data":{}}\n\n');
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname === "/api/session" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "sess_form" } }));
        return;
      }
      if (url.pathname === "/api/session/sess_form/prompt" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "inbox_form" } }));
        return;
      }
      if (url.pathname === "/api/session/sess_form/form/form_1/reply" && req.method === "POST") {
        if (formReplyMode === "500") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "reply failed" }));
          return;
        }
        if (formReplyMode === "404") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "form expired" }));
          return;
        }
        receivedFormAnswer = body.answer;
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === "/api/session/sess_form/form/form_2" && req.method === "DELETE") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "already gone" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const d = new OpenCodeDriver({
      workspaceRoot: tmpDir,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${port}`,
    });
    const events: RunnerEventPayload[] = [];
    d.setEventListener((e) => events.push(e));

    try {
      await d.startTurn({
        runId: "run_form",
        threadId: "th_form",
        cwd: tmpDir,
        prompt: "ask form",
        runtimeMode: "approval-required",
        interactionMode: "default",
      });

      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "form.created",
            data: {
              sessionID: "sess_form",
              form: {
                id: "form_1",
                sessionID: "sess_form",
                fields: [
                  {
                    key: "colors",
                    type: "multiselect",
                    title: "Colors",
                    minItems: 2,
                    options: [
                      { label: "Red", value: "red" },
                      { label: "Blue", value: "blue" },
                      { label: "Green", value: "green" },
                    ],
                  },
                ],
              },
            },
          })}\n\n`,
        );
      }

      const opened = await waitForEvent(
        events,
        (e) => e.run_id === "run_form" && e.kind === "request.opened" && e.data.native_request_id === "form_1",
      );
      const questions = (opened.data.payload as { questions: Array<Record<string, unknown>> }).questions;
      expect(questions[0]).toMatchObject({ id: "colors", required: true, minSelections: 2, min_selections: 2 });

      // Submitting fewer than minItems throws validation error without locking request
      await expect(
        d.respondRequest({
          requestId: "rq_f1",
          runId: "run_form",
          threadId: "th_form",
          nativeRequestId: "form_1",
          status: "answered",
          response: { answers: { colors: ["red"] } },
        }),
      ).rejects.toThrow(/at least 2 selections/i);

      // HTTP 500 delivery failure throws OpenCodeRequestDeliveryError and remains retryable
      await expect(
        d.respondRequest({
          requestId: "rq_f1",
          runId: "run_form",
          threadId: "th_form",
          nativeRequestId: "form_1",
          status: "answered",
          response: { answers: { colors: ["red", "blue"] } },
        }),
      ).rejects.toBeInstanceOf(OpenCodeRequestDeliveryError);

      // Retry with 404 (form gone) -> emits request.expired(answer_not_delivered) AND throws OpenCodeRequestDeliveryError
      formReplyMode = "404";
      await expect(
        d.respondRequest({
          requestId: "rq_f1",
          runId: "run_form",
          threadId: "th_form",
          nativeRequestId: "form_1",
          status: "answered",
          response: { answers: { colors: ["red", "blue"] } },
        }),
      ).rejects.toMatchObject({
        name: "OpenCodeRequestDeliveryError",
        code: "request_answer_not_delivered",
        status: 404,
      });
      const expired = await waitForEvent(
        events,
        (e) =>
          e.run_id === "run_form" &&
          e.kind === "request.expired" &&
          e.data.native_request_id === "form_1",
      );
      expect(expired.data.reason).toBe("answer_not_delivered");

      // Cancelling an already-gone 404 form emits request.expired(cancelled) without throwing
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "form.created",
            data: { sessionID: "sess_form", form: { id: "form_2", sessionID: "sess_form", fields: [] } },
          })}\n\n`,
        );
      }
      await waitForEvent(
        events,
        (e) => e.run_id === "run_form" && e.kind === "request.opened" && e.data.native_request_id === "form_2",
      );
      await expect(
        d.respondRequest({
          requestId: "rq_f2",
          runId: "run_form",
          threadId: "th_form",
          nativeRequestId: "form_2",
          status: "rejected",
          response: {},
        }),
      ).resolves.toBeUndefined();
      const cancelled = await waitForEvent(
        events,
        (e) =>
          e.run_id === "run_form" &&
          e.kind === "request.expired" &&
          e.data.native_request_id === "form_2",
      );
      expect(cancelled.data.reason).toBe("cancelled");
      expect(receivedFormAnswer).toBeUndefined();
    } finally {
      await d.shutdown();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("warns when Stop interrupts an unread v2 steer, stays quiet when delivered, and holds completion while a steer is pending", async () => {
    const sseClients = new Set<http.ServerResponse>();
    let sessCount = 0;
    let steerCount = 0;

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let rawBody = "";
      for await (const chunk of req) rawBody += chunk.toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.5.0" }));
        return;
      }
      if (url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (url.pathname === "/api/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"server.connected","data":{}}\n\n');
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname === "/api/session" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: `sess_steer_${++sessCount}` } }));
        return;
      }
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
      if (promptMatch && req.method === "POST") {
        const sid = promptMatch[1]!;
        const isSteer = body.delivery === "steer";
        const inboxId = isSteer ? `inbox_steer_${++steerCount}` : `inbox_prompt_${sid}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: inboxId } }));
        if (!isSteer) {
          for (const c of sseClients) {
            c.write(
              `data: ${JSON.stringify({ type: "session.execution.started", data: { sessionID: sid } })}\n\n`,
            );
          }
        }
        return;
      }
      const intMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(url.pathname);
      if (intMatch && req.method === "POST") {
        const sid = intMatch[1]!;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        for (const c of sseClients) {
          c.write(
            `data: ${JSON.stringify({ type: "session.execution.interrupted", data: { sessionID: sid } })}\n\n`,
          );
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const d = new OpenCodeDriver({
      workspaceRoot: tmpDir,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${port}`,
    });
    const events: RunnerEventPayload[] = [];
    d.setEventListener((e) => events.push(e));

    try {
      // 1. Unread steer interrupted by Stop -> emits steer_not_delivered warning + unread_steers
      await d.startTurn({
        runId: "run_st_unread",
        threadId: "th_st_unread",
        cwd: tmpDir,
        prompt: "work",
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      await d.steerTurn({
        runId: "run_st_unread",
        threadId: "th_st_unread",
        message: "switch to plan B",
      });
      // session.execution.succeeded while steer is unread MUST hold completion rather than completing prematurely
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "session.execution.succeeded",
            data: { sessionID: "sess_steer_1" },
          })}\n\n`,
        );
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(events.some((e) => e.run_id === "run_st_unread" && e.kind === "run.completed")).toBe(false);

      await d.interruptTurn({ runId: "run_st_unread", threadId: "th_st_unread", reason: "user_stop" });
      const interruptedUnread = await waitForEvent(
        events,
        (e) => e.run_id === "run_st_unread" && e.kind === "run.interrupted",
      );
      const warnItem = events.find(
        (e) =>
          e.run_id === "run_st_unread" &&
          e.kind === "item.upsert" &&
          e.data.kind === "error" &&
          (e.data.payload as { code?: string } | undefined)?.code === "steer_not_delivered",
      );
      expect(warnItem).toBeDefined();
      expect(interruptedUnread.data.unread_steers).toEqual([
        { id: "inbox_steer_1", message: "switch to plan B" },
      ]);

      // 2. Delivered steer before Stop -> NO unread-steer warning
      await d.startTurn({
        runId: "run_st_delivered",
        threadId: "th_st_delivered",
        cwd: tmpDir,
        prompt: "work 2",
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      await d.steerTurn({
        runId: "run_st_delivered",
        threadId: "th_st_delivered",
        message: "already read steer",
      });
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "session.inbox.delivered",
            data: { sessionID: "sess_steer_2", inboxID: "inbox_steer_2" },
          })}\n\n`,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
      await d.interruptTurn({
        runId: "run_st_delivered",
        threadId: "th_st_delivered",
        reason: "user_stop",
      });
      const interruptedDelivered = await waitForEvent(
        events,
        (e) => e.run_id === "run_st_delivered" && e.kind === "run.interrupted",
      );
      expect(interruptedDelivered.data.unread_steers).toBeUndefined();
      expect(
        events.some(
          (e) =>
            e.run_id === "run_st_delivered" &&
            e.kind === "item.upsert" &&
            (e.data.payload as { code?: string } | undefined)?.code === "steer_not_delivered",
        ),
      ).toBe(false);
    } finally {
      await d.shutdown();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("extracts changed file paths for apply_patch, deduplicates unchanged background shell polls, and settles commands/turns after failed status checks", async () => {
    // Direct unit checks for apply_patch file path extraction (metadata.files + movePath + patchText fallback)
    expect(
      extractApplyPatchChanges({
        files: [
          { filePath: "/workspace/first.txt", type: "add" },
          { filePath: "/workspace/old.txt", movePath: "/workspace/new.txt", type: "update" },
        ],
      }),
    ).toEqual([
      { operation: "add", kind: "add", path: "/workspace/first.txt" },
      { operation: "update", kind: "update", path: "/workspace/new.txt", old_path: "/workspace/old.txt" },
    ]);
    expect(
      extractApplyPatchChanges(undefined, {
        patchText: "*** Add File: alpha.ts\n+const a = 1;\n*** Update File: old.ts\n*** Move to: renamed.ts\n",
      }),
    ).toEqual([
      { operation: "add", kind: "add", path: "alpha.ts" },
      { operation: "move", kind: "move", path: "renamed.ts", old_path: "old.ts" },
    ]);

    const sseClients = new Set<http.ServerResponse>();
    let sseCount = 0;
    let shellPollCount = 0;
    let statusCheckFails = false;

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.5.0" }));
        return;
      }
      if (url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (url.pathname === "/api/event") {
        sseCount += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"server.connected","data":{}}\n\n');
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname === "/api/session" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "sess_tools" } }));
        return;
      }
      if (url.pathname === "/api/session/sess_tools/prompt" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "inbox_tools" } }));
        return;
      }
      if (url.pathname === "/api/session/active") {
        if (statusCheckFails) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "status check failed" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: {} }));
        return;
      }
      if (url.pathname === "/api/session/sess_tools/message") {
        if (statusCheckFails) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "messages failed" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (url.pathname === "/api/shell/sh_bg_1/output") {
        shellPollCount += 1;
        res.writeHead(200, { "content-type": "application/json" });
        // Poll 1: unchanged/empty; Poll 2: first real output; Poll 3: unchanged cursor; Poll 4+: more output
        if (shellPollCount === 1) {
          res.end(JSON.stringify({ data: { output: "   \n", cursor: 4, size: 4 } }));
        } else if (shellPollCount === 2) {
          res.end(JSON.stringify({ data: { output: "line1\n", cursor: 10, size: 10 } }));
        } else if (shellPollCount === 3) {
          res.end(JSON.stringify({ data: { output: "", cursor: 10, size: 10 } }));
        } else {
          res.end(JSON.stringify({ data: { output: "line2\n", cursor: 16, size: 16 } }));
        }
        return;
      }
      if (url.pathname === "/api/shell/sh_bg_2/output" || url.pathname === "/api/shell/sh_bg_2") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "shell status check failed" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const d = new OpenCodeDriver({
      workspaceRoot: tmpDir,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${port}`,
      shellPollIntervalMs: 30,
    });
    const events: RunnerEventPayload[] = [];
    d.setEventListener((e) => events.push(e));

    try {
      await d.startTurn({
        runId: "run_tools",
        threadId: "th_tools",
        cwd: tmpDir,
        prompt: "patch and shell",
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      // 1. apply_patch emits file_change with extracted file paths + diff
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.called",
            data: {
              sessionID: "sess_tools",
              id: "call_patch_1",
              name: "apply_patch",
              input: { patchText: "*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second" },
            },
          })}\n\n`,
        );
        // Duplicate identical called event must be deduplicated
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.called",
            data: {
              sessionID: "sess_tools",
              id: "call_patch_1",
              name: "apply_patch",
              input: { patchText: "*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second" },
            },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.success",
            data: {
              sessionID: "sess_tools",
              id: "call_patch_1",
              content: [{ type: "text", text: "Success" }],
              metadata: {
                diff: "--- /workspace/first.txt\n+++ /workspace/first.txt\n+first\n",
                files: [
                  { filePath: "/workspace/first.txt", type: "add" },
                  { filePath: "/workspace/second.txt", type: "add" },
                ],
              },
            },
          })}\n\n`,
        );
      }

      const patchCompleted = await waitForEvent(
        events,
        (e) =>
          e.run_id === "run_tools" &&
          e.kind === "item.upsert" &&
          e.data.native_item_id === "call_patch_1" &&
          e.data.status === "completed",
      );
      expect(patchCompleted.data.kind).toBe("file_change");
      expect(patchCompleted.data.payload).toMatchObject({
        tool_name: "apply_patch",
        path: "/workspace/first.txt",
        files: ["/workspace/first.txt", "/workspace/second.txt"],
        changes: [
          { operation: "add", kind: "add", path: "/workspace/first.txt" },
          { operation: "add", kind: "add", path: "/workspace/second.txt" },
        ],
      });
      // Only 1 running upsert (duplicate deduplicated) + 1 completed upsert
      expect(
        events.filter(
          (e) =>
            e.run_id === "run_tools" &&
            e.kind === "item.upsert" &&
            e.data.native_item_id === "call_patch_1",
        ),
      ).toHaveLength(2);

      // 2. Background shell launches running, polls multiple times without spamming snapshot rows, then settles on shell.exited
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.called",
            data: {
              sessionID: "sess_tools",
              id: "call_sh_1",
              name: "shell",
              input: { command: "npm run dev" },
            },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.success",
            data: {
              sessionID: "sess_tools",
              id: "call_sh_1",
              content: [{ type: "text", text: "Launched" }],
              metadata: { shellID: "sh_bg_1" },
            },
          })}\n\n`,
        );
      }

      // Let 4+ polls run
      const pollDeadline = Date.now() + 2_000;
      while (shellPollCount < 4 && Date.now() < pollDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(shellPollCount).toBeGreaterThanOrEqual(4);

      const runningShellUpserts = events.filter(
        (e) =>
          e.run_id === "run_tools" &&
          e.kind === "item.upsert" &&
          e.data.native_item_id === "call_sh_1" &&
          e.data.kind === "command" &&
          e.data.status === "running",
      );
      // Must publish initial running command + first running update with line1, and NEVER spam more on later polls!
      expect(runningShellUpserts).toHaveLength(2);
      expect((runningShellUpserts[0]!.data.payload as { output?: string }).output).toBeUndefined();
      expect(String((runningShellUpserts[1]!.data.payload as { output?: string }).output ?? "")).toContain("line1");

      // Exit background shell -> final completed command upsert with full accumulated output
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "shell.exited",
            data: { shellID: "sh_bg_1", info: { id: "sh_bg_1", status: "exited", exit: 0 } },
          })}\n\n`,
        );
      }
      const shellDone = await waitForEvent(
        events,
        (e) =>
          e.run_id === "run_tools" &&
          e.kind === "item.upsert" &&
          e.data.native_item_id === "call_sh_1" &&
          e.data.status === "completed",
      );
      expect(shellDone.data.payload).toMatchObject({
        command: "npm run dev",
        exit_code: 0,
      });
      expect(String((shellDone.data.payload as { output?: string }).output ?? "")).toContain("line1");
      expect(String((shellDone.data.payload as { output?: string }).output ?? "")).toContain("line2");

      // 3. Background shell whose poll + status check fails MUST NOT remain stuck `running`
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.called",
            data: {
              sessionID: "sess_tools",
              id: "call_sh_2",
              name: "shell",
              input: { command: "flaky-cmd" },
            },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.success",
            data: {
              sessionID: "sess_tools",
              id: "call_sh_2",
              content: [{ type: "text", text: "Launched" }],
              metadata: { shellID: "sh_bg_2" },
            },
          })}\n\n`,
        );
      }
      const shellFailed = await waitForEvent(
        events,
        (e) =>
          e.run_id === "run_tools" &&
          e.kind === "item.upsert" &&
          e.data.native_item_id === "call_sh_2" &&
          e.data.status === "failed",
      );
      expect(shellFailed.data.kind).toBe("command");

      // 4. Failed session status check after SSE reconnect MUST NOT leave the turn stuck `running`
      statusCheckFails = true;
      for (const c of [...sseClients]) {
        c.end();
      }
      const turnFailed = await waitForEvent(
        events,
        (e) => e.run_id === "run_tools" && e.kind === "run.failed",
        5000,
      );
      expect(turnFailed.data.error_code).toBe("opencode_status_check_failed");
      expect(sseCount).toBeGreaterThanOrEqual(2);
    } finally {
      await d.shutdown();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("evaluates v2 form when conditions before required/minChoices checks, learns model from session.step.started, clears removed limits, ignores repeated terminal tool events, settles running shells on turn end, drains multi-page shell output, and reconciles held steers after failed status check", async () => {
    // 1. v2 form `when` conditions (scalar eq/neq + multiselect eq/neq + unanswered ref -> false)
    const conditionalFields = normalizeV2FormFields([
      {
        key: "mode",
        type: "string",
        title: "Mode",
        required: true,
        options: [
          { label: "Basic", value: "basic" },
          { label: "Advanced", value: "advanced" },
        ],
      },
      {
        key: "details",
        type: "string",
        title: "Details",
        required: true,
        when: [{ field: "mode", eq: "advanced" }],
      },
      {
        key: "features",
        type: "multiselect",
        title: "Features",
        options: [
          { label: "Cache", value: "cache" },
          { label: "TLS", value: "tls" },
        ],
      },
      {
        key: "tls_cert",
        type: "string",
        title: "TLS Cert",
        required: true,
        when: [{ field: "features", eq: "tls" }],
      },
      {
        key: "non_tls_note",
        type: "string",
        title: "Non-TLS Note",
        required: true,
        when: [{ field: "features", neq: "tls" }],
      },
    ]);

    // mode=basic with unanswered features: details, tls_cert, and non_tls_note (unanswered ref -> false) are inactive!
    expect(mapFormAnswersToRecord({ answers: { mode: "basic" } }, conditionalFields)).toEqual({
      mode: "basic",
    });
    // mode=advanced without details MUST reject
    expect(() =>
      mapFormAnswersToRecord({ answers: { mode: "advanced" } }, conditionalFields),
    ).toThrow(/Form field "details" is required/);
    // mode=advanced with details succeeds
    expect(
      mapFormAnswersToRecord({ answers: { mode: "advanced", details: "custom" } }, conditionalFields),
    ).toEqual({ mode: "advanced", details: "custom" });
    // multiselect features=["tls"]: tls_cert is active (required), non_tls_note is inactive
    expect(() =>
      mapFormAnswersToRecord({ answers: { mode: "basic", features: ["tls"] } }, conditionalFields),
    ).toThrow(/Form field "tls_cert" is required/);
    expect(
      mapFormAnswersToRecord(
        { answers: { mode: "basic", features: ["tls"], tls_cert: "cert.pem" } },
        conditionalFields,
      ),
    ).toEqual({ mode: "basic", features: ["tls"], tls_cert: "cert.pem" });
    // multiselect features=["cache"]: tls_cert is inactive, non_tls_note is active (required)
    expect(() =>
      mapFormAnswersToRecord({ answers: { mode: "basic", features: ["cache"] } }, conditionalFields),
    ).toThrow(/Form field "non_tls_note" is required/);

    // 2. Live v2 server covering:
    // - session.step.started setting model without requested model
    // - catalog refresh removing limit clears max_tokens to null + awaited when in flight
    // - repeated session.tool.success does not replace apply_patch file_change or running background shell
    // - multi-page shell output drained on shell.exited
    // - still-running background shell emits explicit tracking_ended terminal item on turn end
    // - held completion reconciles from history after failed reconnect status check
    const sseClients = new Set<http.ServerResponse>();
    let modelPhase: "initial" | "updated_no_limit" = "initial";
    let delayModelListMs = 0;
    let sessSeq = 0;
    let failActiveStatus = false;
    let heldSteerDeliveredInHistory = false;

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let rawBody = "";
      for await (const chunk of req) rawBody += chunk.toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.5.0" }));
        return;
      }
      if (url.pathname === "/api/model") {
        const respond = () => {
          res.writeHead(200, { "content-type": "application/json" });
          if (modelPhase === "initial") {
            res.end(
              JSON.stringify({
                location: { directory: tmpDir },
                data: [
                  {
                    id: "auto-model",
                    providerID: "openai",
                    name: "Auto Model",
                    enabled: true,
                    limit: { input: 64_000 },
                  },
                ],
              }),
            );
          } else {
            // Limit omitted for auto-model -> must clear max_tokens to null!
            res.end(
              JSON.stringify({
                location: { directory: tmpDir },
                data: [
                  {
                    id: "auto-model",
                    providerID: "openai",
                    name: "Auto Model",
                    enabled: true,
                  },
                ],
              }),
            );
          }
        };
        if (delayModelListMs > 0) {
          setTimeout(respond, delayModelListMs);
        } else {
          respond();
        }
        return;
      }
      if (url.pathname === "/api/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"server.connected","data":{}}\n\n');
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname === "/api/session" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: `sess_rev_${++sessSeq}` } }));
        return;
      }
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
      if (promptMatch && req.method === "POST") {
        const isSteer = body.delivery === "steer";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: isSteer ? "inbox_held_1" : `inbox_${promptMatch[1]}` } }));
        return;
      }
      if (url.pathname === "/api/session/active") {
        if (failActiveStatus) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "status down" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: {} }));
        return;
      }
      if (url.pathname === "/api/session/sess_rev_2/message") {
        res.writeHead(200, { "content-type": "application/json" });
        if (heldSteerDeliveredInHistory) {
          res.end(
            JSON.stringify({
              data: [
                { id: "inbox_sess_rev_2", type: "user", content: [{ type: "text", text: "first" }] },
                { id: "inbox_held_1", type: "user", content: [{ type: "text", text: "steer msg" }] },
                {
                  id: "asst_follow",
                  type: "assistant",
                  blocks: [{ type: "text", ordinal: 0, text: "Followup done" }],
                },
                { id: "idle_follow", type: "idle", outcome: "succeeded" },
              ],
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              data: [
                { id: "inbox_sess_rev_2", type: "user", content: [{ type: "text", text: "first" }] },
              ],
            }),
          );
        }
        return;
      }
      if (url.pathname === "/api/shell/sh_paged/output") {
        const cursor = Number(url.searchParams.get("cursor") ?? "0");
        res.writeHead(200, { "content-type": "application/json" });
        if (cursor === 0) {
          res.end(JSON.stringify({ data: { output: "page1-", cursor: 6, size: 12 } }));
        } else if (cursor === 6) {
          res.end(JSON.stringify({ data: { output: "page2", cursor: 12, size: 12 } }));
        } else {
          res.end(JSON.stringify({ data: { output: "", cursor: 12, size: 12 } }));
        }
        return;
      }
      if (url.pathname === "/api/shell/sh_linger/output") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { output: "", cursor: 0, size: 0 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const liveUsages: OpenCodeContextUsageUpdate[] = [];
    const d = new OpenCodeDriver({
      workspaceRoot: tmpDir,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${port}`,
      onContextUsage: (u) => liveUsages.push(u),
      shellPollIntervalMs: 500,
    });
    const events: RunnerEventPayload[] = [];
    d.setEventListener((e) => events.push(e));

    try {
      // Turn 1: NO requested model -> learns openai/auto-model from session.step.started
      await d.startTurn({
        runId: "run_rev_1",
        threadId: "th_rev_1",
        cwd: tmpDir,
        prompt: "auto model + tools",
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      // Wait for initial catalog to populate 64_000
      const catDeadline = Date.now() + 2_000;
      while (d.getModelContextWindow("openai/auto-model", tmpDir) !== 64_000 && Date.now() < catDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(d.getModelContextWindow("openai/auto-model", tmpDir)).toBe(64_000);

      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "session.step.started",
            data: { sessionID: "sess_rev_1", model: { providerID: "openai", id: "auto-model" } },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.step.ended",
            data: {
              sessionID: "sess_rev_1",
              id: "st_1",
              tokens: { input: 500, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          })}\n\n`,
        );
        // apply_patch + repeated session.tool.success MUST NOT downgrade file_change to tool_call
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.called",
            data: { sessionID: "sess_rev_1", id: "ap_1", name: "apply_patch", input: { patchText: "*** Add File: a.ts\n+1" } },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.success",
            data: {
              sessionID: "sess_rev_1",
              id: "ap_1",
              content: [{ type: "text", text: "ok" }],
              metadata: { files: [{ filePath: "/w/a.ts", type: "add" }] },
            },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.success",
            data: {
              sessionID: "sess_rev_1",
              id: "ap_1",
              content: [{ type: "text", text: "ok" }],
              metadata: { files: [{ filePath: "/w/a.ts", type: "add" }] },
            },
          })}\n\n`,
        );
        // Background shell with multi-page output on shell.exited + repeated session.tool.success ignored
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.called",
            data: { sessionID: "sess_rev_1", id: "sh_call_1", name: "shell", input: { command: "cat big.log" } },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.success",
            data: { sessionID: "sess_rev_1", id: "sh_call_1", metadata: { shellID: "sh_paged" } },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.success",
            data: { sessionID: "sess_rev_1", id: "sh_call_1", metadata: { shellID: "sh_paged" } },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "shell.exited",
            data: { shellID: "sh_paged", info: { id: "sh_paged", status: "exited", exit: 0 } },
          })}\n\n`,
        );
        // Lingering background shell still running when turn finishes
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.called",
            data: { sessionID: "sess_rev_1", id: "sh_call_2", name: "shell", input: { command: "tail -f log" } },
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.tool.success",
            data: { sessionID: "sess_rev_1", id: "sh_call_2", metadata: { shellID: "sh_linger" } },
          })}\n\n`,
        );
      }

      const pagedDone = await waitForEvent(
        events,
        (e) => e.run_id === "run_rev_1" && e.kind === "item.upsert" && e.data.native_item_id === "sh_call_1" && e.data.status === "completed",
      );
      expect((pagedDone.data.payload as { output?: string }).output).toBe("page1-page2");
      expect(liveUsages[0]?.usage.max_tokens).toBe(64_000);

      // Now trigger a delayed model.updated that REMOVES the limit while cached 64_000 exists,
      // and immediately complete the turn -> driver MUST wait for the in-flight refresh and clear max_tokens to null!
      modelPhase = "updated_no_limit";
      delayModelListMs = 50;
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "model.updated",
            location: { directory: tmpDir },
            data: {},
          })}\n\n`,
        );
        c.write(
          `data: ${JSON.stringify({
            type: "session.execution.succeeded",
            data: { sessionID: "sess_rev_1" },
          })}\n\n`,
        );
      }

      const comp1 = await waitForEvent(
        events,
        (e) => e.run_id === "run_rev_1" && e.kind === "run.completed",
      );
      expect((comp1.data.context_usage as { max_tokens?: number | null } | undefined)?.max_tokens).toBeNull();

      // Repeated session.tool.success on ap_1 must NOT emit a generic tool_call
      const apUpserts = events.filter(
        (e) => e.run_id === "run_rev_1" && e.kind === "item.upsert" && e.data.native_item_id === "ap_1",
      );
      expect(apUpserts.every((e) => e.data.kind === "file_change")).toBe(true);
      expect(apUpserts).toHaveLength(2);

      // Lingering background shell sh_call_2 must receive an explicit tracking_ended terminal upsert before run.completed
      const lingerEnd = events.find(
        (e) =>
          e.run_id === "run_rev_1" &&
          e.kind === "item.upsert" &&
          e.data.native_item_id === "sh_call_2" &&
          e.data.status === "completed",
      );
      expect(lingerEnd).toBeDefined();
      expect((lingerEnd?.data.payload as { tracking_ended?: boolean; exit_code?: number }).tracking_ended).toBe(true);
      expect((lingerEnd?.data.payload as { exit_code?: number }).exit_code).toBeUndefined();

      // Turn 2: held completion + SSE drop + failed status check reconciles from history once steer + follow-up settle
      await d.startTurn({
        runId: "run_rev_2",
        threadId: "th_rev_2",
        cwd: tmpDir,
        prompt: "first",
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      await d.steerTurn({ runId: "run_rev_2", threadId: "th_rev_2", message: "steer msg" });
      for (const c of sseClients) {
        c.write(
          `data: ${JSON.stringify({
            type: "session.execution.succeeded",
            data: { sessionID: "sess_rev_2" },
          })}\n\n`,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
      expect(events.some((e) => e.run_id === "run_rev_2" && e.kind === "run.completed")).toBe(false);

      // Drop SSE with failing status check while steer & follow-up ALREADY settled in history!
      failActiveStatus = true;
      heldSteerDeliveredInHistory = true;
      for (const c of [...sseClients]) {
        c.end();
      }
      await waitForEvent(events, (e) => e.run_id === "run_rev_2" && e.kind === "run.completed", 5_000);
      const text2 = events
        .filter((e) => e.run_id === "run_rev_2" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join("");
      expect(text2).toBe("Followup done");
    } finally {
      await d.shutdown();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("stops idle local opencode serve via releaseIdleSession, preserves external servers, defers for agent dev servers, and resumes seamlessly without session_lost", async () => {
    const pidLogPath = path.join(tmpDir, "opencode-idle-pids.log");
    const stateFile = path.join(tmpDir, "opencode-idle-state.json");

    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_OPENCODE_PID_LOG", "MOCK_OPENCODE_STATE_FILE"],
      baseEnv: {
        ...process.env,
        MOCK_OPENCODE_PID_LOG: pidLogPath,
        MOCK_OPENCODE_STATE_FILE: stateFile,
      },
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // Turn 1 spawns local opencode serve #1
    const started1 = await driver.startTurn({
      runId: "run_oc_idle_1",
      threadId: "th_oc_idle",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "First opencode turn",
    });
    expect(started1.nativeThreadId).toBe("oc_sess_1");
    await waitForEvent(events, (e) => e.run_id === "run_oc_idle_1" && e.kind === "run.completed");

    const pid1 = Number((await fs.readFile(pidLogPath, "utf8")).trim().split(/\r?\n/)[0]);
    expect(isPidAlive(pid1)).toBe(true);
    // OpenCode's own listening HTTP port must NOT be mistaken for an agent-spawned dev server
    expect(await driver.hasPendingBackgroundWork()).toBe(false);

    // Idle release stops local opencode serve #1
    expect(await driver.releaseIdleSession()).toBe(true);
    expect(isPidAlive(pid1)).toBe(false);

    // Turn 2 restarts opencode serve #2 and seamlessly resumes persisted session oc_sess_1 (NO session_lost!)
    const started2 = await driver.startTurn({
      runId: "run_oc_idle_2",
      threadId: "th_oc_idle",
      nativeThreadId: started1.nativeThreadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:SPAWN_DEV_SERVER]",
    });
    expect(started2.nativeThreadId).toBe(started1.nativeThreadId);
    const started2Ev = await waitForEvent(
      events,
      (e) => e.run_id === "run_oc_idle_2" && e.kind === "run.started",
    );
    expect(started2Ev.data.session_lost).toBeUndefined();
    await waitForEvent(events, (e) => e.run_id === "run_oc_idle_2" && e.kind === "run.completed");

    const devText = events
      .filter((e) => e.run_id === "run_oc_idle_2" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    const devInfo = JSON.parse(devText.replace(/^DEV_SERVER:/, "")) as { pid: number; port: number };
    const pidsAfter = (await fs.readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map(Number);
    expect(pidsAfter).toHaveLength(2);
    const pid2 = pidsAfter[1]!;

    try {
      // Agent-spawned dev server is listening -> releaseIdleSession MUST defer and keep it alive!
      expect(await driver.hasPendingBackgroundWork()).toBe(true);
      expect(await driver.releaseIdleSession()).toBe(false);
      expect(isPidAlive(devInfo.pid)).toBe(true);
      expect(isPidAlive(pid2)).toBe(true);

      // Once dev server stops, releaseIdleSession stops opencode serve #2 cleanly
      process.kill(devInfo.pid, "SIGTERM");
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && (await driver.hasPendingBackgroundWork())) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(await driver.hasPendingBackgroundWork()).toBe(false);
      expect(await driver.releaseIdleSession()).toBe(true);
      expect(isPidAlive(pid2)).toBe(false);
    } finally {
      try {
        process.kill(devInfo.pid, "SIGKILL");
      } catch {
        // already exited
      }
    }

    // External OpenCode server is NEVER stopped by releaseIdleSession
    const extSrv = http.createServer((req, res) => {
      if (req.url === "/global/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ healthy: true, version: "1.19.6-ext" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => extSrv.listen(0, "127.0.0.1", () => resolve()));
    const extPort = (extSrv.address() as { port: number }).port;
    const extDriver = new OpenCodeDriver({
      workspaceRoot: tmpDir,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${extPort}`,
    });
    try {
      await extDriver.ensureSession();
      expect(await extDriver.hasPendingBackgroundWork()).toBe(false);
      expect(await extDriver.releaseIdleSession()).toBe(true);
      // External server is still healthy and listening
      const healthRes = await fetch(`http://127.0.0.1:${extPort}/global/health`);
      expect(healthRes.status).toBe(200);
    } finally {
      await extDriver.shutdown();
      extSrv.closeAllConnections();
      await new Promise<void>((resolve) => extSrv.close(() => resolve()));
    }
  });

  it("prepareForUpdate stops idle runner-owned opencode serve before binary swap", async () => {
    const spawnedPids: number[] = [];
    const origSpawn = ledger.spawn.bind(ledger);
    ledger.spawn = async (...args) => {
      const handle = await origSpawn(...args);
      spawnedPids.push(handle.pgid);
      return handle;
    };

    driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      baseEnv: { ...process.env, OPENAI_API_KEY: "sk-test-opencode-prepare" },
    });

    await driver.ensureSession();
    expect(driver.hasActiveTurns()).toBe(false);
    expect(spawnedPids).toHaveLength(1);
    const firstPid = spawnedPids[0]!;
    expect(isPidAlive(firstPid)).toBe(true);

    await driver.prepareForUpdate();
    expect(isPidAlive(firstPid)).toBe(false);

    // Subsequent probe spawns a fresh server process cleanly.
    const snap = await driver.probe();
    expect(snap.status).toBe("ready");
    expect(spawnedPids).toHaveLength(2);
    expect(spawnedPids[1]).not.toBe(firstPid);
  });

  it("extracts OpenCode 2 patch/edit diffs & line counts, backgrounds foreground commands on steer, and preserves 429 resets_at and usage diagnostics", async () => {
    // 1. OpenCode 2 patch metadata aliases (file/status) and per-file unified patches + line counts.
    expect(
      extractApplyPatchChanges({
        files: [{ file: "src/app.ts", status: "update" }],
      }),
    ).toEqual([{ operation: "update", kind: "update", path: "src/app.ts" }]);
    expect(
      extractOpenCodeFilePatches({
        files: [
          { patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 },
          { patch: "@@ -1 +1,2 @@\n-a\n+a\n+b\n", additions: 2, deletions: 1 },
        ],
      }),
    ).toEqual({
      diffStr: "@@ -1 +1 @@\n-old\n+new\n@@ -1 +1,2 @@\n-a\n+a\n+b\n",
      additions: 3,
      deletions: 2,
    });
    expect(
      extractOpenCodeUsageLimitResetAt(JSON.stringify({ error: { resets_at: 1_800_000_000 } })),
    ).toBe(new Date(1_800_000_000 * 1000).toISOString());

    // 2. Live HTTP server testing OpenCode 2 steer backgrounding, patch/edit items, 429 reset_at, and descriptive usage failure.
    const sseClients: http.ServerResponse[] = [];
    let backgroundCalls = 0;
    let usageStatus = 401;
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/info" || url.pathname === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, healthy: true, version: "2.3.2" }));
        return;
      }
      if (url.pathname === "/api/experimental/usage/limits") {
        res.writeHead(usageStatus, { "Content-Type": "text/plain" });
        res.end("Unauthorized");
        return;
      }
      if (url.pathname === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(": ok\n\n");
        sseClients.push(res);
        req.on("close", () => {
          const idx = sseClients.indexOf(res);
          if (idx >= 0) sseClients.splice(idx, 1);
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/session") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "sess_v2_bg" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/session/sess_v2_bg/prompt") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ inboxID: "inbox_steer_1" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/session/sess_v2_bg/background") {
        backgroundCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({}));
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const client = new OpenCodeClient({ baseUrl, apiVersion: "v2" });
      const failedUsage = await client.readUsageLimits(tmpDir);
      expect(failedUsage).toEqual({
        kind: "failed",
        message: "OpenCode usage request failed (HTTP 401). Check the OpenCode API key.",
      });
      usageStatus = 403;
      expect(await client.readUsageLimits(tmpDir)).toEqual({ kind: "unsupported" });

      driver = new OpenCodeDriver({
        workspaceRoot: tmpDir,
        processLedger: ledger,
        serverUrl: baseUrl,
      });
      const events: RunnerEventPayload[] = [];
      driver.setEventListener((e) => events.push(e));

      await driver.startTurn({
        runId: "run_v2_fixes",
        threadId: "th_v2_fixes",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "run shell and patch",
      });

      const emitSse = (payload: Record<string, unknown>) => {
        for (const c of sseClients) {
          c.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };

      // Foreground shell tool starts -> steer must trigger POST /api/session/:id/background.
      emitSse({
        type: "session.tool.called",
        data: {
          sessionID: "sess_v2_bg",
          id: "call_sh_1",
          name: "shell",
          input: { command: "sleep 30" },
        },
      });
      await waitForEvent(
        events,
        (e) => e.kind === "item.upsert" && e.data.native_item_id === "call_sh_1",
      );

      await driver.steerTurn({
        runId: "run_v2_fixes",
        threadId: "th_v2_fixes",
        message: "check status instead",
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(backgroundCalls).toBe(1);

      // OpenCode ignores a move requested before the job exists. The progress event that
      // announces the job must request it again for the unread steer (T3 Code #63508).
      const shellStarted = {
        type: "session.tool.progress",
        data: { sessionID: "sess_v2_bg", id: "call_sh_1", metadata: { shellID: "sh_1" } },
      };
      emitSse(shellStarted);
      await vi.waitFor(() => expect(backgroundCalls).toBe(2));
      const backgroundSession = vi.spyOn(OpenCodeClient.prototype, "backgroundSession");
      emitSse(shellStarted);

      // Single-file OpenCode 2 "patch" and "edit" items keep patch diffs, line counts, and operation.
      emitSse({
        type: "session.tool.called",
        data: { sessionID: "sess_v2_bg", id: "call_p2", name: "patch", input: {} },
      });
      emitSse({
        type: "session.tool.success",
        data: {
          sessionID: "sess_v2_bg",
          id: "call_p2",
          content: [{ type: "text", text: "ok" }],
          metadata: {
            files: [
              {
                file: "src/index.ts",
                status: "update",
                patch: "@@ -1 +1,2 @@\n-a\n+a\n+b",
                additions: 2,
                deletions: 1,
              },
            ],
          },
        },
      });
      const patchItem = await waitForEvent(
        events,
        (e) =>
          e.kind === "item.upsert" &&
          e.data.native_item_id === "call_p2" &&
          e.data.status === "completed",
      );
      // Events are handled in order, so the repeated progress event was handled before this item.
      expect(backgroundSession).not.toHaveBeenCalled();
      backgroundSession.mockRestore();
      expect(patchItem.data.kind).toBe("file_change");
      expect(patchItem.data.payload).toMatchObject({
        tool_name: "patch",
        path: "src/index.ts",
        operation: "update",
        additions: 2,
        deletions: 1,
      });
      expect(String((patchItem.data.payload as Record<string, unknown>).diff)).toContain("@@ -1 +1,2 @@");

      // ChatGPT 429 error preserves reset_at.
      emitSse({
        type: "session.execution.failed",
        data: {
          sessionID: "sess_v2_bg",
          error: {
            type: "provider.rate-limit",
            message: "Rate limited",
            response: { body: JSON.stringify({ error: { resets_at: 1_800_000_000 } }) },
          },
        },
      });
      const failed = await waitForEvent(events, (e) => e.kind === "run.failed");
      expect(failed.data.error_class).toBe("usage_limit");
      expect(failed.data.reset_at).toBe(new Date(1_800_000_000 * 1000).toISOString());
    } finally {
      await driver?.shutdown();
      for (const c of sseClients) c.end();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
