import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProcessLedger } from "../src/core/processLedger.js";
import { OpenCodeDriver } from "../src/drivers/opencode/opencodeDriver.js";
import type { RunnerEventPayload } from "../src/protocol/types.js";

const MOCK_OPENCODE_SCRIPT = fileURLToPath(
  new URL("./fixtures/mockOpenCodeServer.mjs", import.meta.url),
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
    expect(beforeBoot.version).toBe("1.15.0-mock");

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

    // Token usage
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
    expect(v1Text).toContain('"response":"always"');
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
        expect(probeRes.version).toBe("1.15.0-mock");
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
});
