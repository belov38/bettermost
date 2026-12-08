import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CliInstallStatus, ManagedCliInstaller } from "../src/core/cliInstaller.js";
import { ProcessLedger } from "../src/core/processLedger.js";
import {
  AntigravityDriver,
  selectAntigravityPermissionOutcome,
} from "../src/drivers/antigravity/antigravityDriver.js";
import {
  mapSessionUpdate,
  type AntigravityEventMapperContext,
} from "../src/drivers/antigravity/eventMapper.js";
import type { RunnerEventPayload } from "../src/protocol/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, "fixtures", "antigravity");
const fakeAgy = path.join(here, "helpers", "fakeAgy.mjs");

function waitForEvent(
  events: RunnerEventPayload[],
  predicate: (ev: RunnerEventPayload) => boolean,
  timeoutMs = 5_000,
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
    }, 10);
  });
}

function makeFakeInstaller(opts: {
  status: CliInstallStatus;
  executable?: string;
}): ManagedCliInstaller {
  return {
    status: () => opts.status,
    currentExecutable: async () => opts.executable,
    ensure: async () => opts.executable ?? "/unused/antigravity",
  } as unknown as ManagedCliInstaller;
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

async function readLogMessages(logPath: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fs.readFile(logPath, "utf8");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("antigravity eventMapper", () => {
  function makeCtx(): AntigravityEventMapperContext {
    return {
      threadId: "thread-1",
      runId: "run-1",
      nativeThreadId: "sess-1",
      toolCalls: new Map(),
    };
  }

  it("maps agent_message_chunk and agent_thought_chunk to text.delta and reasoning.delta", () => {
    const ctx = makeCtx();
    const thought = mapSessionUpdate(
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Thinking..." },
        messageId: "t1",
      },
      ctx,
    );
    expect(thought).toEqual([
      {
        kind: "reasoning.delta",
        thread_id: "thread-1",
        run_id: "run-1",
        native_thread_id: "sess-1",
        data: { delta: "Thinking...", native_item_id: "t1" },
      },
    ]);

    const text = mapSessionUpdate(
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello world" },
        messageId: "m1",
      },
      ctx,
    );
    expect(text).toEqual([
      {
        kind: "text.delta",
        thread_id: "thread-1",
        run_id: "run-1",
        native_thread_id: "sess-1",
        data: { delta: "Hello world", native_item_id: "m1" },
      },
    ]);
  });

  it("merges tool_call and tool_call_update for execute, edit, and other kinds", () => {
    const ctx = makeCtx();
    const execStart = mapSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        title: "Run command",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: "cat hello.txt", Cwd: "/workspace" },
      },
      ctx,
    );
    expect(execStart).toHaveLength(1);
    expect(execStart[0]?.kind).toBe("item.upsert");
    expect(execStart[0]?.data).toMatchObject({
      native_item_id: "call_1",
      kind: "command",
      status: "running",
      payload: {
        command: "cat hello.txt",
        cwd: "/workspace",
      },
    });

    const execDone = mapSessionUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "hi\n" } }],
        rawOutput: { combinedOutput: "hi\n", exitCode: 0 },
      },
      ctx,
    );
    expect(execDone).toHaveLength(1);
    expect(execDone[0]?.data).toMatchObject({
      native_item_id: "call_1",
      kind: "command",
      status: "completed",
      payload: {
        command: "cat hello.txt",
        cwd: "/workspace",
        output: "hi\n",
        exit_code: 0,
      },
    });

    const editEv = mapSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_2",
        title: "Edit hello.txt",
        kind: "edit",
        status: "completed",
        content: [
          {
            type: "diff",
            path: "/workspace/hello.txt",
            oldText: "hi\n",
            newText: "hi\nbye\n",
          },
        ],
      },
      ctx,
    );
    expect(editEv[0]?.data).toMatchObject({
      native_item_id: "call_2",
      kind: "file_change",
      status: "completed",
      title: "Edit hello.txt",
      payload: {
        changes: [
          {
            path: "/workspace/hello.txt",
            old_text: "hi\n",
            new_text: "hi\nbye\n",
          },
        ],
      },
    });

    const readEv = mapSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_3",
        title: "Read package.json",
        kind: "read",
        status: "completed",
        rawInput: { Path: "/workspace/package.json" },
      },
      ctx,
    );
    expect(readEv[0]?.data).toMatchObject({
      native_item_id: "call_3",
      kind: "tool_call",
      status: "completed",
      title: "Read package.json",
    });
  });

  it("maps plan updates to item.upsert plan items", () => {
    const ctx = makeCtx();
    const evs = mapSessionUpdate(
      {
        sessionUpdate: "plan",
        entries: [
          { content: "Inspect codebase", priority: "high", status: "completed" },
          { content: "Implement feature", priority: "medium", status: "in_progress" },
          { content: "Run tests", priority: "low", status: "pending" },
        ],
      },
      ctx,
    );
    expect(evs).toHaveLength(1);
    expect(evs[0]?.kind).toBe("item.upsert");
    expect(evs[0]?.data).toMatchObject({
      kind: "plan",
      status: "running",
      title: "Plan",
      payload: {
        steps: [
          { id: "step-1", text: "Inspect codebase", status: "completed", priority: "high" },
          { id: "step-2", text: "Implement feature", status: "running", priority: "medium" },
          { id: "step-3", text: "Run tests", status: "pending", priority: "low" },
        ],
      },
    });
  });
});

describe("selectAntigravityPermissionOutcome", () => {
  it("matches options by kind rather than hardcoded optionId", () => {
    const options = [
      { optionId: "opt_custom_once", name: "Once", kind: "allow_once" as const },
      { optionId: "opt_custom_always", name: "Always", kind: "allow_always" as const },
      { optionId: "opt_custom_deny", name: "Deny", kind: "reject_once" as const },
    ];
    expect(selectAntigravityPermissionOutcome(options, "accept")).toEqual({
      outcome: "selected",
      optionId: "opt_custom_once",
    });
    expect(selectAntigravityPermissionOutcome(options, "acceptForSession")).toEqual({
      outcome: "selected",
      optionId: "opt_custom_always",
    });
    expect(selectAntigravityPermissionOutcome(options, "decline")).toEqual({
      outcome: "selected",
      optionId: "opt_custom_deny",
    });
    expect(selectAntigravityPermissionOutcome(options, "cancel")).toEqual({
      outcome: "cancelled",
    });
  });
});

describe("AntigravityDriver", () => {
  let tmpDir: string;
  let stateDir: string;
  let workspaceRoot: string;
  let processLedger: ProcessLedger;
  let drivers: AntigravityDriver[];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-agy-driver-test-"));
    stateDir = path.join(tmpDir, "state");
    workspaceRoot = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceRoot, { recursive: true });
    processLedger = await ProcessLedger.create({ stateDir });
    drivers = [];
  });

  afterEach(async () => {
    for (const d of drivers) {
      await d.shutdown();
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function createDriver(opts: {
    binaryPath?: string;
    installer?: ManagedCliInstaller;
    extraEnv?: Record<string, string>;
  }): AntigravityDriver {
    const d = new AntigravityDriver({
      ...(opts.binaryPath !== undefined ? { binaryPath: opts.binaryPath } : {}),
      ...(opts.installer !== undefined ? { installer: opts.installer } : {}),
      stateDir,
      workspaceRoot,
      processLedger,
      baseEnv: {
        ...process.env,
        FAKE_AGY_INIT: path.join(fixturesDir, "initialize.json"),
        ...opts.extraEnv,
      },
      extraAllowedEnv: [
        "FAKE_AGY_INIT",
        "FAKE_AGY_RESPONSES",
        "FAKE_AGY_SCRIPT",
        "FAKE_AGY_STDERR",
        "FAKE_AGY_STDOUT_PRELUDE",
        "FAKE_AGY_EXIT_AFTER_MS",
        "FAKE_AGY_LOG",
      ],
    });
    drivers.push(d);
    return d;
  }

  it("probe() returns installing while installer.status().phase === 'installing'", async () => {
    const driver = createDriver({
      installer: makeFakeInstaller({ status: { phase: "installing", version: "1.5.26" } }),
    });
    const snap = await driver.probe();
    expect(snap.driverKind).toBe("antigravity");
    expect(snap.status).toBe("installing");
    expect(snap.authStatus).toBe("unknown");
    expect(snap.models).toEqual([]);
  });

  it("probe() returns error with message when installer.status().phase === 'failed'", async () => {
    const driver = createDriver({
      installer: makeFakeInstaller({
        status: { phase: "failed", version: "1.5.26", error: "download failed: ECONNREFUSED" },
      }),
    });
    const snap = await driver.probe();
    expect(snap.status).toBe("error");
    expect(snap.error).toContain("download failed");
    expect(snap.models).toEqual([]);
  });

  it("probe() returns unauthenticated when session/new returns -32000", async () => {
    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: path.join(fixturesDir, "session-new.json"),
      },
    });
    const snap = await driver.probe();
    expect(snap.status).toBe("ready");
    expect(snap.authStatus).toBe("unauthenticated");
    expect(snap.version).toBe("1.5.25");
    expect(snap.models).toEqual([]);
    expect(snap.capabilities.authMethods).toEqual([
      "browser_callback",
      "upstream_api_key",
      "sign_out",
    ]);
    expect(snap.capabilities.authUpstreams).toEqual([
      { id: "gemini", display_name: "Gemini API key", configured: false, managed: false },
      { id: "vertex", display_name: "Vertex AI API key", configured: false, managed: false },
    ]);
  });

  it("probe() returns ready with models parsed from session/new configOptions", async () => {
    const sessionNewReady = await writeJsonFixture(tmpDir, "session-new-ready.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          result: {
            sessionId: "sess-probe-1",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-2.5-pro",
                options: [
                  { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
                  { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
                ],
              },
              {
                id: "thought_level",
                name: "Thinking",
                category: "thought_level",
                type: "select",
                currentValue: "medium",
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          },
        },
      },
    ]);

    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: { FAKE_AGY_RESPONSES: sessionNewReady },
    });
    const snap = await driver.probe();
    expect(snap.status).toBe("ready");
    expect(snap.authStatus).toBe("authenticated");
    expect(snap.version).toBe("1.5.25");
    expect(snap.models).toEqual([
      {
        id: "gemini-2.5-pro",
        display_name: "Gemini 2.5 Pro",
        supports_reasoning: true,
        supported_efforts: ["low", "medium", "high"],
        default_effort: "medium",
        is_default: true,
      },
      {
        id: "gemini-2.5-flash",
        display_name: "Gemini 2.5 Flash",
        supports_reasoning: true,
        supported_efforts: ["low", "medium", "high"],
        default_effort: "medium",
      },
    ]);
  });

  it("probe() rejects agy below 1.5.1 with status error 'Antigravity 1.5.1+ required'", async () => {
    const oldInit = await writeJsonFixture(tmpDir, "init-old.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.0" },
          },
        },
      },
    ]);
    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: { FAKE_AGY_INIT: oldInit },
    });
    const snap = await driver.probe();
    expect(snap.status).toBe("error");
    expect(snap.version).toBe("1.5.0");
    expect(snap.error).toBe("Antigravity 1.5.1+ required");
  });

  it("getAuthRuntimeConfig() includes geminiHome, resolved binaryPath, and sanitized childEnv", () => {
    const driver = createDriver({ binaryPath: fakeAgy });
    const cfg = driver.getAuthRuntimeConfig();
    expect(cfg.driverKind).toBe("antigravity");
    expect(cfg.binaryPath).toBe(fakeAgy);
    expect(cfg.workspaceRoot).toBe(workspaceRoot);
    expect(cfg.geminiHome).toBe(path.join(stateDir, "antigravity", "gemini"));
    expect(cfg.childEnv.GEMINI_HOME).toBe(cfg.geminiHome);
    expect(cfg.childEnv.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
  });

  it("startTurn streams reasoning, text deltas, and tool calls then run.completed from prompt-turn.jsonl", async () => {
    const sessionNewOk = await writeJsonFixture(tmpDir, "session-new-ok.json", [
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

    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: path.join(fixturesDir, "prompt-turn.jsonl"),
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    const started = await driver.startTurn({
      runId: "run-turn-1",
      threadId: "thread-turn-1",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "create hello.txt with hi",
    });
    expect(started.nativeThreadId).toBe("b614edf8-02e3-4c28-93d1-0cc2a4db6d5b");

    await waitForEvent(events, (e) => e.kind === "run.completed");

    const reasoning = events
      .filter((e) => e.kind === "reasoning.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(reasoning).toContain("hello.txt");

    const text = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toBe("I'll create hello.txt now.Created hello.txt and appended a second line.");

    const upserts = events.filter((e) => e.kind === "item.upsert");
    const completedCmd = upserts.find(
      (e) => e.data.native_item_id === "call_exec_1" && e.data.status === "completed",
    );
    expect(completedCmd?.data).toMatchObject({
      kind: "command",
      payload: { command: "cat hello.txt", exit_code: 0, output: "hi\n" },
    });

    const fileChange = upserts.find((e) => e.data.native_item_id === "call_edit_1");
    expect(fileChange?.data).toMatchObject({
      kind: "file_change",
      status: "completed",
    });

    expect(driver.hasActiveTurns()).toBe(false);
  });

  it("permission request becomes request.opened and respondRequest(accept) answers allow_once by kind", async () => {
    const logPath = path.join(tmpDir, "perm-log.jsonl");
    const sessionNewOk = await writeJsonFixture(tmpDir, "session-new-perm.json", [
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
    // Clone permission.jsonl but replace optionId with a custom non-matching id to prove matching is by `kind`.
    const rawPerm = (await fs.readFile(path.join(fixturesDir, "permission.jsonl"), "utf8")).replaceAll(
      '"optionId": "allow_once"',
      '"optionId": "custom_allow_once_id"',
    );
    const customPermScript = path.join(tmpDir, "permission-custom.jsonl");
    await fs.writeFile(customPermScript, rawPerm, "utf8");

    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: customPermScript,
        FAKE_AGY_LOG: logPath,
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-perm-1",
      threadId: "thread-perm-1",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "create hello.txt with hi",
    });

    const opened = await waitForEvent(events, (e) => e.kind === "request.opened");
    expect(opened.data.kind).toBe("approval");
    expect(driver.hasActiveTurns()).toBe(true);
    expect(driver.beginAuthExclusive()).toBeUndefined();

    await driver.respondRequest({
      requestId: "req-1",
      runId: "run-perm-1",
      threadId: "thread-perm-1",
      nativeRequestId: String(opened.data.native_request_id),
      status: "approved",
      response: { decision: "accept" },
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");

    const msgs = await readLogMessages(logPath);
    const permReply = msgs.find((m) => m.id === "perm-1");
    expect(permReply).toMatchObject({
      id: "perm-1",
      result: { outcome: { outcome: "selected", optionId: "custom_allow_once_id" } },
    });
  });

  it("full-access runtime mode auto-approves permission requests without emitting request.opened", async () => {
    const logPath = path.join(tmpDir, "full-access-log.jsonl");
    const sessionNewOk = await writeJsonFixture(tmpDir, "session-new-full.json", [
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

    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: path.join(fixturesDir, "permission.jsonl"),
        FAKE_AGY_LOG: logPath,
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-full-1",
      threadId: "thread-full-1",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "create hello.txt with hi",
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(events.some((e) => e.kind === "request.opened")).toBe(false);

    const msgs = await readLogMessages(logPath);
    const permReply = msgs.find((m) => m.id === "perm-1");
    expect(permReply).toMatchObject({
      id: "perm-1",
      result: { outcome: { outcome: "selected", optionId: "allow_always" } },
    });
  });

  it("interruptTurn sends session/cancel and emits run.interrupted", async () => {
    const logPath = path.join(tmpDir, "cancel-log.jsonl");
    const sessionNewOk = await writeJsonFixture(tmpDir, "session-new-cancel.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "sess-cancel-1" } } },
    ]);
    const cancelScript = await writeJsonlFixture(tmpDir, "cancel-script.jsonl", [
      {
        dir: "out",
        msg: {
          jsonrpc: "2.0",
          id: 10,
          method: "session/prompt",
          params: { sessionId: "sess-cancel-1", prompt: [{ type: "text", text: "work" }] },
        },
      },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-cancel-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Starting..." },
            },
          },
        },
      },
      {
        dir: "out",
        msg: {
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "sess-cancel-1" },
        },
      },
      {
        dir: "in",
        msg: { jsonrpc: "2.0", id: 10, result: { stopReason: "cancelled" } },
      },
    ]);

    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: cancelScript,
        FAKE_AGY_LOG: logPath,
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-cancel-1",
      threadId: "thread-cancel-1",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "work",
    });

    await waitForEvent(events, (e) => e.kind === "text.delta");
    await driver.interruptTurn({
      runId: "run-cancel-1",
      threadId: "thread-cancel-1",
      reason: "user_cancelled",
    });

    const interrupted = await waitForEvent(events, (e) => e.kind === "run.interrupted");
    expect(interrupted.data.reason).toBe("user_cancelled");
    expect(events.filter((e) => e.kind === "run.completed")).toHaveLength(0);

    const msgs = await readLogMessages(logPath);
    expect(
      msgs.some(
        (m) =>
          m.method === "session/cancel" &&
          (m.params as { sessionId?: string })?.sessionId === "sess-cancel-1",
      ),
    ).toBe(true);
  });

  it("startTurn with nativeThreadId uses session/load and suppresses replayed history updates", async () => {
    const logPath = path.join(tmpDir, "load-log.jsonl");
    const loadScript = await writeJsonlFixture(tmpDir, "load-script.jsonl", [
      {
        dir: "out",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          method: "session/load",
          params: { sessionId: "existing-session-42", cwd: workspaceRoot, mcpServers: [] },
        },
      },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "existing-session-42",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "OLD HISTORY SHOULD NOT RE-EMIT" },
            },
          },
        },
      },
      {
        dir: "in",
        msg: { jsonrpc: "2.0", id: 2, result: {} },
      },
      {
        dir: "out",
        msg: {
          jsonrpc: "2.0",
          id: 3,
          method: "session/prompt",
          params: {
            sessionId: "existing-session-42",
            prompt: [{ type: "text", text: "follow-up" }],
          },
        },
      },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "existing-session-42",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "New reply" },
            },
          },
        },
      },
      {
        dir: "in",
        msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } },
      },
    ]);

    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_SCRIPT: loadScript,
        FAKE_AGY_LOG: logPath,
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    const started = await driver.startTurn({
      runId: "run-load-1",
      threadId: "thread-load-1",
      nativeThreadId: "existing-session-42",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "follow-up",
    });
    expect(started.nativeThreadId).toBe("existing-session-42");

    await waitForEvent(events, (e) => e.kind === "run.completed");

    const text = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toBe("New reply");

    const msgs = await readLogMessages(logPath);
    expect(msgs.some((m) => m.method === "session/load")).toBe(true);
    expect(msgs.some((m) => m.method === "session/new")).toBe(false);
  });

  it("generateTitle uses one-shot session/new + session/prompt and falls back to 60 chars on error", async () => {
    const titleSessionNew = await writeJsonFixture(tmpDir, "title-session-new.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "sess-title-1" } } },
    ]);
    const titleScript = await writeJsonlFixture(tmpDir, "title-script.jsonl", [
      {
        dir: "out",
        msg: { jsonrpc: "2.0", id: 3, method: "session/prompt", params: {} },
      },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-title-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: '"Create Hello File"' },
            },
          },
        },
      },
      { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
    ]);

    const okDriver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: titleSessionNew,
        FAKE_AGY_SCRIPT: titleScript,
      },
    });
    const title = await okDriver.generateTitle({
      threadId: "thread-title-1",
      promptExcerpt: "Please create hello.txt with the string hi",
      responseExcerpt: "Done",
    });
    expect(title).toBe("Create Hello File");

    const failingDriver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: path.join(fixturesDir, "session-new.json"), // -32000 unauth
      },
    });
    const longPrompt =
      "This is a very long prompt excerpt that exceeds sixty characters and should be truncated cleanly";
    const fallback = await failingDriver.generateTitle({
      threadId: "thread-title-2",
      promptExcerpt: longPrompt,
      responseExcerpt: "",
    });
    expect(fallback).toBe(longPrompt.slice(0, 60));
  });

  it("probe() parses grouped configOptions and resolves executable via installer.currentExecutable()", async () => {
    const groupedSessionNew = await writeJsonFixture(tmpDir, "session-new-grouped.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          result: {
            sessionId: "sess-grouped-1",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-2.5-pro",
                options: [
                  {
                    group: "gemini",
                    name: "Gemini",
                    options: [
                      { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
                      { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    ]);
    const driver = createDriver({
      installer: makeFakeInstaller({
        status: { phase: "ready", version: "1.5.25" },
        executable: fakeAgy,
      }),
      extraEnv: { FAKE_AGY_RESPONSES: groupedSessionNew },
    });
    const snap = await driver.probe();
    expect(snap.status).toBe("ready");
    expect(snap.authStatus).toBe("authenticated");
    expect(snap.models.map((m) => m.id)).toEqual(["gemini-2.5-pro", "gemini-2.5-flash"]);
    expect(driver.getAuthRuntimeConfig().binaryPath).toBe(fakeAgy);
  });

  it("respondRequest handles decline (reject_once by kind) and cancel outcomes", async () => {
    for (const testCase of [
      {
        decision: "decline",
        expectedOutcome: { outcome: "selected", optionId: "custom_reject_id" },
      },
      {
        decision: "cancel",
        expectedOutcome: { outcome: "cancelled" },
      },
    ] as const) {
      const logPath = path.join(tmpDir, `perm-${testCase.decision}-log.jsonl`);
      const sessionNewOk = await writeJsonFixture(
        tmpDir,
        `session-new-${testCase.decision}.json`,
        [
          { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 2,
              result: { sessionId: "b614edf8-02e3-4c28-93d1-0cc2a4db6d5b" },
            },
          },
        ],
      );
      const rawPerm = (
        await fs.readFile(path.join(fixturesDir, "permission.jsonl"), "utf8")
      ).replaceAll('"optionId": "reject_once"', '"optionId": "custom_reject_id"');
      const customPermScript = path.join(tmpDir, `perm-${testCase.decision}.jsonl`);
      await fs.writeFile(customPermScript, rawPerm, "utf8");

      const driver = createDriver({
        binaryPath: fakeAgy,
        extraEnv: {
          FAKE_AGY_RESPONSES: sessionNewOk,
          FAKE_AGY_SCRIPT: customPermScript,
          FAKE_AGY_LOG: logPath,
        },
      });
      const events: RunnerEventPayload[] = [];
      driver.setEventListener((ev) => events.push(ev));

      await driver.startTurn({
        runId: `run-${testCase.decision}`,
        threadId: `thread-${testCase.decision}`,
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: workspaceRoot,
        prompt: "run",
      });
      const opened = await waitForEvent(events, (e) => e.kind === "request.opened");
      await driver.respondRequest({
        requestId: `req-${testCase.decision}`,
        runId: `run-${testCase.decision}`,
        threadId: `thread-${testCase.decision}`,
        nativeRequestId: String(opened.data.native_request_id),
        status: "rejected",
        response: { decision: testCase.decision },
      });
      await waitForEvent(events, (e) => e.kind === "run.completed");

      const msgs = await readLogMessages(logPath);
      const permReply = msgs.find((m) => m.id === "perm-1");
      expect(permReply).toMatchObject({
        id: "perm-1",
        result: { outcome: testCase.expectedOutcome },
      });
    }
  });

  it("startTurn applies requested model via session/set_config_option and supports steerTurn", async () => {
    const logPath = path.join(tmpDir, "steer-log.jsonl");
    const responses = await writeJsonFixture(tmpDir, "steer-responses.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          result: {
            sessionId: "sess-steer-1",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-2.5-flash",
                options: [
                  { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
                  { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
                ],
              },
            ],
          },
        },
      },
      {
        dir: "out",
        msg: { jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: {} },
      },
      {
        dir: "in",
        msg: { jsonrpc: "2.0", id: 3, result: { configOptions: [] } },
      },
    ]);
    const steerScript = await writeJsonlFixture(tmpDir, "steer-script.jsonl", [
      {
        dir: "out",
        msg: { jsonrpc: "2.0", id: 10, method: "session/prompt", params: {} },
      },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-steer-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Part 1 " },
            },
          },
        },
      },
      {
        dir: "out",
        msg: { jsonrpc: "2.0", id: 11, method: "session/prompt", params: {} },
      },
      {
        dir: "in",
        msg: { jsonrpc: "2.0", id: 10, result: { stopReason: "end_turn" } },
      },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-steer-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Part 2" },
            },
          },
        },
      },
      {
        dir: "in",
        msg: { jsonrpc: "2.0", id: 11, result: { stopReason: "end_turn" } },
      },
    ]);

    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: responses,
        FAKE_AGY_SCRIPT: steerScript,
        FAKE_AGY_LOG: logPath,
      },
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-steer-1",
      threadId: "thread-steer-1",
      model: "gemini-2.5-pro",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "first prompt",
    });

    await waitForEvent(events, (e) => e.kind === "text.delta");
    await driver.steerTurn({
      runId: "run-steer-1",
      threadId: "thread-steer-1",
      message: "steer message",
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");

    const text = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toBe("Part 1 Part 2");

    const msgs = await readLogMessages(logPath);
    expect(
      msgs.some(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as { configId?: string; value?: string })?.configId === "model" &&
          (m.params as { configId?: string; value?: string })?.value === "gemini-2.5-pro",
      ),
    ).toBe(true);
    expect(msgs.filter((m) => m.method === "session/prompt")).toHaveLength(2);
  });
});
