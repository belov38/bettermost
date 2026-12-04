import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProcessLedger } from "../src/core/processLedger.js";
import { CodexDriver } from "../src/drivers/codex/codexDriver.js";
import { buildCodexChildEnv, parseLaunchArgs } from "../src/drivers/codex/env.js";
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
});
