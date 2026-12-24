import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ManagedCliInstaller, type CliInstallStatus } from "../src/core/cliInstaller.js";
import { BETTERMOST_COWORK_INSTRUCTIONS } from "../src/core/mcp.js";
import { ProcessLedger } from "../src/core/processLedger.js";
import { clearKnownSecrets, registerKnownSecret } from "../src/core/redact.js";
import {
  ANTIGRAVITY_IDLE_TIMEOUT_MS,
  AntigravityDriver,
  antigravityChildToolSessionId,
  buildAntigravitySessionMeta,
  isAntigravityForwardedChildToolUpdate,
  selectAntigravityPermissionOutcome,
} from "../src/drivers/antigravity/antigravityDriver.js";
import {
  ANTIGRAVITY_MANAGED_AUTH_FILENAME,
  resolveAntigravityHome,
} from "../src/drivers/antigravity/env.js";
import {
  mapSessionUpdate,
  type AntigravityEventMapperContext,
} from "../src/drivers/antigravity/eventMapper.js";
import { resolveAntigravityAsset } from "../src/index.js";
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

  it("maps agent_message_chunk and agent_thought_chunk to text.delta, reasoning.delta, and reasoning.done on transition", () => {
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
        kind: "reasoning.done",
        thread_id: "thread-1",
        run_id: "run-1",
        native_thread_id: "sess-1",
        data: { native_item_id: "t1", summary: "Thinking..." },
      },
      {
        kind: "text.delta",
        thread_id: "thread-1",
        run_id: "run-1",
        native_thread_id: "sess-1",
        data: { delta: "Hello world", native_item_id: "m1" },
      },
    ]);
  });

  it("redacts secrets in edit tool titles and payloads", () => {
    const ctx: AntigravityEventMapperContext = {
      ...makeCtx(),
      knownSecrets: ["custom-secret-value-1234"],
    };
    const editEv = mapSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_edit_secret",
        title: "Edit file with AIzaSyD1234567890abcdefghijklmnop_XYZ and custom-secret-value-1234",
        kind: "edit",
        status: "completed",
        content: [
          {
            type: "diff",
            path: "/workspace/env.txt",
            oldText: "",
            newText: "GEMINI_API_KEY=top_secret_val\n",
          },
        ],
      },
      ctx,
    );
    const title = String(editEv[0]?.data.title);
    expect(title).not.toContain("AIzaSyD1234567890abcdefghijklmnop_XYZ");
    expect(title).not.toContain("custom-secret-value-1234");
    expect(JSON.stringify(editEv[0]?.data.payload)).not.toContain("top_secret_val");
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
    clearKnownSecrets();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function createDriver(opts: {
    binaryPath?: string;
    installer?: ManagedCliInstaller;
    extraEnv?: Record<string, string>;
    probeTimeoutMs?: number;
    titleTimeoutMs?: number;
    unrequestedCancelGraceMs?: number;
    log?: (level: "debug" | "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) => void;
  }): AntigravityDriver {
    const d = new AntigravityDriver({
      ...(opts.binaryPath !== undefined ? { binaryPath: opts.binaryPath } : {}),
      ...(opts.installer !== undefined ? { installer: opts.installer } : {}),
      ...(opts.probeTimeoutMs !== undefined ? { probeTimeoutMs: opts.probeTimeoutMs } : {}),
      ...(opts.titleTimeoutMs !== undefined ? { titleTimeoutMs: opts.titleTimeoutMs } : {}),
      ...(opts.unrequestedCancelGraceMs !== undefined
        ? { unrequestedCancelGraceMs: opts.unrequestedCancelGraceMs }
        : {}),
      ...(opts.log ? { log: opts.log } : {}),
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
        ...Object.keys(opts.extraEnv ?? {}),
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

    const reasoningDone = events.find((e) => e.kind === "reasoning.done");
    expect(reasoningDone?.data).toMatchObject({
      native_item_id: "t1",
      summary: reasoning,
    });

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

  it("sends the model before the first prompt even when agy already lists it as current (T3 Code #63688)", async () => {
    const logPath = path.join(tmpDir, "resend-log.jsonl");
    const responses = await writeJsonFixture(tmpDir, "resend-responses.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          result: {
            sessionId: "sess-resend-1",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-2.5-pro",
                options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
              },
            ],
          },
        },
      },
      {
        dir: "out",
        msg: { jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: {} },
      },
      { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { configOptions: [] } } },
    ]);
    const script = await writeJsonlFixture(tmpDir, "resend-script.jsonl", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 10, method: "session/prompt", params: {} } },
      { dir: "in", msg: { jsonrpc: "2.0", id: 10, result: { stopReason: "end_turn" } } },
    ]);
    const driver = createDriver({
      binaryPath: fakeAgy,
      extraEnv: {
        FAKE_AGY_RESPONSES: responses,
        FAKE_AGY_SCRIPT: script,
        FAKE_AGY_LOG: logPath,
      },
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));
    await driver.startTurn({
      runId: "run-resend-1",
      threadId: "thread-resend-1",
      model: "gemini-2.5-pro",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "hello",
    });
    await waitForEvent(events, (e) => e.kind === "run.completed" || e.kind === "run.failed");

    const methods = (await readLogMessages(logPath)).map((m) => m.method);
    expect(methods).toContain("session/set_config_option");
    expect(methods.indexOf("session/set_config_option")).toBeLessThan(
      methods.indexOf("session/prompt"),
    );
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

  it("probe() and generateTitle() enforce timeouts on hung initialize and terminate child processes", async () => {
    const pidFile = path.join(tmpDir, "hung.pid");
    const hungBin = path.join(tmpDir, "hungAgy.sh");
    await fs.writeFile(
      hungBin,
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nwhile :; do sleep 1; done\n`,
      { mode: 0o755 },
    );

    const driver = createDriver({
      binaryPath: hungBin,
      probeTimeoutMs: 1500,
      titleTimeoutMs: 1500,
    });

    const snap = await driver.probe();
    expect(snap.status).toBe("error");
    expect(snap.error).toMatch(/timed out/i);
    const probePid = Number((await fs.readFile(pidFile, "utf8")).trim());
    expect(() => process.kill(probePid, 0)).toThrow();

    await fs.rm(pidFile, { force: true });
    const longPrompt =
      "A long prompt excerpt that should fall back to sixty characters on hung title init";
    const title = await driver.generateTitle({
      threadId: "thread-title-timeout",
      promptExcerpt: longPrompt,
      responseExcerpt: "",
    });
    expect(title).toBe(longPrompt.slice(0, 60));
    const titlePid = Number((await fs.readFile(pidFile, "utf8")).trim());
    expect(() => process.kill(titlePid, 0)).toThrow();
  });

  it("interruptTurn during session/set_config_option aborts before run.started and session/prompt", async () => {
    const logPath = path.join(tmpDir, "interrupt-config.jsonl");
    const delayedConfigBin = path.join(tmpDir, "delayedConfigAgy.mjs");
    await fs.writeFile(
      delayedConfigBin,
      [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        `const logPath = ${JSON.stringify(logPath)};`,
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  appendFileSync(logPath, JSON.stringify(msg) + '\\n');",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-cfg-1', configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'flash', options: [{ value: 'flash', name: 'Flash' }, { value: 'pro', name: 'Pro' }] }] } });",
        "  } else if (msg.method === 'session/set_config_option') {",
        "    // Hold reply indefinitely until interrupted (deterministic; no timer race).",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: delayedConfigBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    const startPromise = driver.startTurn({
      runId: "run-cfg-int",
      threadId: "thread-cfg-int",
      model: "pro",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "hello",
    });

    // Wait until session/set_config_option is in flight, then interrupt.
    let sawConfigRequest = false;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        const msgs = await readLogMessages(logPath);
        if (msgs.some((m) => m.method === "session/set_config_option")) {
          sawConfigRequest = true;
          break;
        }
      } catch {
        // not created yet
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(sawConfigRequest).toBe(true);

    await driver.interruptTurn({
      runId: "run-cfg-int",
      threadId: "thread-cfg-int",
      reason: "user_cancelled_during_config",
    });
    await startPromise;

    expect(events.some((e) => e.kind === "run.interrupted")).toBe(true);
    expect(events.some((e) => e.kind === "run.started")).toBe(false);
    const msgs = await readLogMessages(logPath);
    expect(msgs.some((m) => m.method === "session/prompt")).toBe(false);
  });

  it("shutdown() aborts in-flight startTurn open without leaking child processes", async () => {
    const pidFile = path.join(tmpDir, "shutdown-race.pid");
    const hungBin = path.join(tmpDir, "shutdownRaceAgy.mjs");
    await fs.writeFile(
      hungBin,
      [
        "#!/usr/bin/env node",
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: hungBin });
    const startPromise = driver
      .startTurn({
        runId: "run-shut-1",
        threadId: "thread-shut-1",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspaceRoot,
        prompt: "hi",
      })
      .catch((err) => err);

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      try {
        await fs.access(pidFile);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    const childPid = Number((await fs.readFile(pidFile, "utf8")).trim());

    await driver.shutdown();
    const res = await startPromise;
    expect(res).toBeInstanceOf(Error);
    expect(() => process.kill(childPid, 0)).toThrow();
  });

  it("steerTurn rejection preserves a live turn and superseded initial prompt does not interrupt", async () => {
    // Case A: steer prompt rejects with -32603 while initial prompt is still running.
    const steerRejectBin = path.join(tmpDir, "steerRejectAgy.mjs");
    await fs.writeFile(
      steerRejectBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "let promptCount = 0;",
        "let firstPromptId;",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-steer-reject' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    promptCount += 1;",
        "    if (promptCount === 1) {",
        "      firstPromptId = msg.id;",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-steer-reject', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } } });",
        "    } else {",
        "      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'session busy' } });",
        "      setTimeout(() => {",
        "        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-steer-reject', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' Done!' } } } });",
        "        send({ jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'end_turn' } });",
        "      }, 30);",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driverA = createDriver({ binaryPath: steerRejectBin });
    const eventsA: RunnerEventPayload[] = [];
    driverA.setEventListener((ev) => eventsA.push(ev));

    await driverA.startTurn({
      runId: "run-steer-rej",
      threadId: "thread-steer-rej",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "start",
    });
    await waitForEvent(eventsA, (e) => e.kind === "text.delta");
    await driverA.steerTurn({
      runId: "run-steer-rej",
      threadId: "thread-steer-rej",
      message: "rejected steer",
    });
    await waitForEvent(eventsA, (e) => e.kind === "run.completed");
    expect(eventsA.some((e) => e.kind === "run.failed")).toBe(false);
    expect(
      eventsA
        .filter((e) => e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join(""),
    ).toBe("Working... Done!");

    // Case B: initial prompt returns stopReason "cancelled" (superseded) while steer prompt is running.
    const steerSupersedeBin = path.join(tmpDir, "steerSupersedeAgy.mjs");
    await fs.writeFile(
      steerSupersedeBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "let promptCount = 0;",
        "let firstPromptId;",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-steer-sup' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    promptCount += 1;",
        "    if (promptCount === 1) {",
        "      firstPromptId = msg.id;",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-steer-sup', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Initial thought' }, messageId: 't_sup' } } });",
        "    } else {",
        "      send({ jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'cancelled' } });",
        "      setTimeout(() => {",
        "        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "      }, 30);",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driverB = createDriver({ binaryPath: steerSupersedeBin });
    const eventsB: RunnerEventPayload[] = [];
    driverB.setEventListener((ev) => eventsB.push(ev));

    await driverB.startTurn({
      runId: "run-steer-sup",
      threadId: "thread-steer-sup",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "start",
    });
    await waitForEvent(eventsB, (e) => e.kind === "reasoning.delta");
    await driverB.steerTurn({
      runId: "run-steer-sup",
      threadId: "thread-steer-sup",
      message: "new direction",
    });
    await waitForEvent(eventsB, (e) => e.kind === "run.completed");
    expect(eventsB.some((e) => e.kind === "run.interrupted")).toBe(false);
    // Turn ended with open reasoning; finalizeTurn must flush reasoning.done before run.completed.
    const doneIdx = eventsB.findIndex((e) => e.kind === "reasoning.done");
    const completedIdx = eventsB.findIndex((e) => e.kind === "run.completed");
    expect(doneIdx).toBeGreaterThan(-1);
    expect(doneIdx).toBeLessThan(completedIdx);
  });

  it("latest channel manifest failure transitions probe() from installing to error with message", async () => {
    let rejectFetch!: (err: Error) => void;
    const deferredFetch = (() =>
      new Promise<Response>((_, reject) => {
        rejectFetch = reject;
      })) as unknown as typeof fetch;

    const installer = new ManagedCliInstaller({
      rootDir: path.join(stateDir, "clis"),
      tool: "antigravity",
      validate: async () => {},
    });
    const driver = createDriver({ installer });

    const installPromise = installer.ensureFrom(() =>
      resolveAntigravityAsset("latest", "linux_amd64", { fetchImpl: deferredFetch }),
    );

    const installingSnap = await driver.probe();
    expect(installingSnap.status).toBe("installing");

    rejectFetch(new Error("ECONNREFUSED manifest host unreachable"));
    await expect(installPromise).rejects.toThrow("ECONNREFUSED");

    const failedSnap = await driver.probe();
    expect(failedSnap.status).toBe("error");
    expect(failedSnap.error).toContain("ECONNREFUSED");
  });

  it("redacts managed Antigravity custom API keys from stderr logs and error events", async () => {
    const geminiHome = resolveAntigravityHome(stateDir);
    await fs.mkdir(geminiHome, { recursive: true });
    const secretKey = "custom_antigravity_api_key_secret_98765";
    await fs.writeFile(
      path.join(geminiHome, ANTIGRAVITY_MANAGED_AUTH_FILENAME),
      JSON.stringify({ method: "gemini-api-key", apiKey: secretKey }),
      { mode: 0o600 },
    );

    const leakyBin = path.join(tmpDir, "leakyAgy.mjs");
    await fs.writeFile(
      leakyBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        `const secret = ${JSON.stringify(secretKey)};`,
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "process.stderr.write(`stderr leaked ${secret}\\n`);",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-leak-1' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `upstream rejected ${secret}` } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const driver = createDriver({
      binaryPath: leakyBin,
      log: (_level, message, meta) => logs.push({ message, ...(meta ? { meta } : {}) }),
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-leak-1",
      threadId: "thread-leak-1",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "trigger error",
    });

    const failed = await waitForEvent(events, (e) => e.kind === "run.failed");
    expect(String(failed.data.error_message)).not.toContain(secretKey);
    expect(String(failed.data.error_message)).toContain("[REDACTED]");
    expect(JSON.stringify(logs)).not.toContain(secretKey);
  });

  it("interruptTurn cancels a turn while ACP initialize is hung and emits run.interrupted", async () => {
    const hungInitBin = path.join(tmpDir, "hungInitTurn.sh");
    await fs.writeFile(hungInitBin, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });

    const driver = createDriver({ binaryPath: hungInitBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    const startPromise = driver.startTurn({
      runId: "run-stop-init",
      threadId: "thread-stop-init",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "hello",
    });

    await new Promise((r) => setTimeout(r, 100));
    await driver.interruptTurn({
      runId: "run-stop-init",
      threadId: "thread-stop-init",
      reason: "user_stopped_early",
    });
    await startPromise;

    expect(events.some((e) => e.kind === "run.interrupted" && e.data.reason === "user_stopped_early")).toBe(true);
    expect(events.some((e) => e.kind === "run.started")).toBe(false);
    expect(driver.hasActiveTurns()).toBe(false);
  });

  it("acceptForSession resolves already-pending sibling approvals on the same run", async () => {
    const siblingBin = path.join(tmpDir, "siblingPermAgy.mjs");
    await fs.writeFile(
      siblingBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "let promptId = null;",
        "const resolved = {};",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-sib-1' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    promptId = msg.id;",
        "    const opts = [{ optionId: 'o_once', name: 'Once', kind: 'allow_once' }, { optionId: 'o_always', name: 'Always', kind: 'allow_always' }];",
        "    send({ jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: { sessionId: 'sess-sib-1', toolCall: { toolCallId: 'tc1', title: 'Cmd 1', kind: 'execute' }, options: opts } });",
        "    send({ jsonrpc: '2.0', id: 'p2', method: 'session/request_permission', params: { sessionId: 'sess-sib-1', toolCall: { toolCallId: 'tc2', title: 'Cmd 2', kind: 'execute' }, options: opts } });",
        "  } else if (msg.id === 'p1' || msg.id === 'p2') {",
        "    resolved[msg.id] = msg.result?.outcome?.optionId;",
        "    if (resolved.p1 && resolved.p2 && promptId !== null) {",
        "      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: siblingBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-sib",
      threadId: "thread-sib",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "run two commands",
    });

    const openedDeadline = Date.now() + 3000;
    while (events.filter((e) => e.kind === "request.opened").length < 2 && Date.now() < openedDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const opened = events.filter((e) => e.kind === "request.opened");
    expect(opened).toHaveLength(2);

    await driver.respondRequest({
      requestId: "req-1",
      runId: "run-sib",
      threadId: "thread-sib",
      nativeRequestId: String(opened[0]!.data.native_request_id),
      status: "approved",
      response: { decision: "acceptForSession" },
    });

    const completed = await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(completed.kind).toBe("run.completed");
  });

  it("generateTitle redacts credentials before returning or truncating fallback and generated titles", async () => {
    const customKey = "custom-title-secret-99887766";
    const geminiHome = resolveAntigravityHome(stateDir);
    await fs.mkdir(geminiHome, { recursive: true });
    await fs.writeFile(
      path.join(geminiHome, ANTIGRAVITY_MANAGED_AUTH_FILENAME),
      JSON.stringify({ method: "gemini-api-key", apiKey: customKey }),
      { mode: 0o600 },
    );

    const fallbackDriver = createDriver({ binaryPath: "/nonexistent/agy-title-bin" });
    const fallbackTitle = await fallbackDriver.generateTitle({
      threadId: "t-redact-fb",
      promptExcerpt: `Please debug ${customKey} and AIzaSyD1234567890abcdefghijk`,
      responseExcerpt: "",
    });
    expect(fallbackTitle).not.toContain(customKey);
    expect(fallbackTitle).not.toContain("AIzaSyD1234567890abcdefghijk");
    expect(fallbackTitle).toContain("[REDACTED]");

    const echoTitleBin = path.join(tmpDir, "echoTitleAgy.mjs");
    await fs.writeFile(
      echoTitleBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        `const secret = ${JSON.stringify(customKey)};`,
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-t-1' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-t-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixing ' + secret + ' leak' } } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );
    const liveDriver = createDriver({ binaryPath: echoTitleBin });
    const generated = await liveDriver.generateTitle({
      threadId: "t-redact-gen",
      promptExcerpt: "Fix auth",
      responseExcerpt: "",
    });
    expect(generated).not.toContain(customKey);
    expect(generated).toContain("[REDACTED]");
  });

  it("interruptTurn immediately wakes an auth-queued turn and emits run.interrupted without releasing the auth gate", async () => {
    const driver = createDriver({ binaryPath: "/nonexistent/should-not-spawn" });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    const releaseGate = driver.beginAuthExclusive();
    expect(releaseGate).toBeDefined();

    const startPromise = driver.startTurn({
      runId: "run-auth-queued",
      threadId: "thread-auth-queued",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "wait for auth",
    });

    await new Promise((r) => setTimeout(r, 20));
    await driver.interruptTurn({
      runId: "run-auth-queued",
      threadId: "thread-auth-queued",
      reason: "user_stopped_queued",
    });

    // Must resolve immediately even while the auth gate is still held.
    await startPromise;
    expect(events.some((e) => e.kind === "run.interrupted" && e.data.reason === "user_stopped_queued")).toBe(true);
    // Auth gate must still be held (second beginAuthExclusive returns undefined until released).
    expect(driver.beginAuthExclusive()).toBeUndefined();
    releaseGate!();
  });

  it("passes per-turn MCP HTTP server when advertised and refreshes configOptions after model change", async () => {
    const logPath = path.join(tmpDir, "mcp-model-refresh.jsonl");
    const mcpBin = path.join(tmpDir, "mcpModelAgy.mjs");
    await fs.writeFile(
      mcpBin,
      [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        `const logPath = ${JSON.stringify(logPath)};`,
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  appendFileSync(logPath, JSON.stringify(msg) + '\\n');",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' }, agentCapabilities: { mcpCapabilities: { http: true } } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-mcp-1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'model-a', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] }, { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }] } });",
        "  } else if (msg.method === 'session/set_config_option') {",
        "    if (msg.params.configId === 'model') {",
        "      // Model switch resets thought_level to medium.",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'model-b', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] }, { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }] } });",
        "    } else {",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });",
        "    }",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: mcpBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-mcp-refresh",
      threadId: "thread-mcp-refresh",
      model: "model-b",
      reasoningEffort: "high",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "test mcp",
      mcp: {
        serverName: "bettermost",
        url: "http://127.0.0.1:43210/mcp",
        bearerToken: "scoped_mcp_tok_123",
      },
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");
    const msgs = await readLogMessages(logPath);
    const sessionNew = msgs.find((m) => m.method === "session/new") as {
      params?: { mcpServers?: Array<{ type: string; name: string; url: string; headers: Array<{ name: string; value: string }> }> };
    };
    expect(sessionNew?.params?.mcpServers).toEqual([
      {
        type: "http",
        name: "bettermost",
        url: "http://127.0.0.1:43210/mcp",
        headers: [{ name: "Authorization", value: "Bearer scoped_mcp_tok_123" }],
      },
    ]);
    const configCalls = msgs.filter((m) => m.method === "session/set_config_option") as Array<{
      params?: { configId?: string; value?: string };
    }>;
    expect(configCalls.map((c) => [c.params?.configId, c.params?.value])).toEqual([
      ["model", "model-b"],
      ["thought_level", "high"],
    ]);
  });

  it("redacts secrets split across streamed agent_message_chunk and agent_thought_chunk deltas", async () => {
    const geminiHome = resolveAntigravityHome(stateDir);
    await fs.mkdir(geminiHome, { recursive: true });
    const managedSecret = "managed-split-secret-token-778899";
    await fs.writeFile(
      path.join(geminiHome, ANTIGRAVITY_MANAGED_AUTH_FILENAME),
      JSON.stringify({ method: "gemini-api-key", apiKey: managedSecret }),
      { mode: 0o600 },
    );

    const aizaPart1 = "AIzaSySplitKeyFirstHalf123456"; // already >24 chars
    const aizaPart2 = "SecondHalfTail99887766";
    const splitBin = path.join(tmpDir, "splitSecretAgy.mjs");
    await fs.writeFile(
      splitBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        `const managed = ${JSON.stringify(managedSecret)};`,
        `const aiza1 = ${JSON.stringify(aizaPart1)};`,
        `const aiza2 = ${JSON.stringify(aizaPart2)};`,
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-split-1' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-split-1', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-1', content: { type: 'text', text: 'Checking ' + managed.slice(0, 14) } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-split-1', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-1', content: { type: 'text', text: managed.slice(14) + ' ok' } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-split-1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'Found ' + aiza1 } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-split-1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: aiza2 + ' end.' } } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: splitBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-split-redact",
      threadId: "thread-split-redact",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "inspect",
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(managedSecret);
    expect(serialized).not.toContain(managedSecret.slice(0, 14));
    expect(serialized).not.toContain(managedSecret.slice(14));
    expect(serialized).not.toContain(aizaPart1);
    expect(serialized).not.toContain(aizaPart2);

    const textCombined = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(textCombined).toBe("Found [REDACTED] end.");

    const reasoningDone = events.find((e) => e.kind === "reasoning.done");
    expect(reasoningDone?.data.summary).toBe("Checking [REDACTED] ok");
  });

  it("completes the turn if initial session/prompt succeeds before a concurrent steer rejects", async () => {
    const steerRaceBin = path.join(tmpDir, "steerRaceAgy.mjs");
    await fs.writeFile(
      steerRaceBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "let promptCount = 0;",
        "let firstPromptId = null;",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-steer-race' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    promptCount += 1;",
        "    if (promptCount === 1) {",
        "      firstPromptId = msg.id;",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-steer-race', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } } } });",
        "    } else {",
        "      // Initial prompt completes first, then steer rejects as unsupported.",
        "      send({ jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'end_turn' } });",
        "      setTimeout(() => {",
        "        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'concurrent prompt rejected' } });",
        "      }, 20);",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: steerRaceBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-steer-race",
      threadId: "thread-steer-race",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "start",
    });
    await waitForEvent(events, (e) => e.kind === "text.delta");
    await driver.steerTurn({
      runId: "run-steer-race",
      threadId: "thread-steer-race",
      message: "late steer",
    });

    const completed = await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(completed.data.stop_reason).toBe("end_turn");
    expect(events.some((e) => e.kind === "run.failed")).toBe(false);
  });

  it("retains authSource=managed_store on transient probe error and clears it on unauthenticated", async () => {
    const geminiHome = resolveAntigravityHome(stateDir);
    await fs.mkdir(geminiHome, { recursive: true });
    await fs.writeFile(
      path.join(geminiHome, ANTIGRAVITY_MANAGED_AUTH_FILENAME),
      JSON.stringify({ method: "oauth-personal" }),
      { mode: 0o600 },
    );

    const transientErrBin = path.join(tmpDir, "transientProbeAgy.mjs");
    await fs.writeFile(
      transientErrBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'upstream 503 temporary outage' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const errSnap = await createDriver({ binaryPath: transientErrBin }).probe();
    expect(errSnap.authStatus).toBe("error");
    expect(errSnap.capabilities?.authSource).toBe("managed_store");

    const unauthBin = path.join(tmpDir, "unauthProbeAgy.mjs");
    await fs.writeFile(
      unauthBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const unauthSnap = await createDriver({ binaryPath: unauthBin }).probe();
    expect(unauthSnap.authStatus).toBe("unauthenticated");
    expect(unauthSnap.capabilities?.authSource).toBe("none");
  });

  it("resolveAntigravityAsset throws an actionable error when pinned channel lacks a musl target", async () => {
    await expect(resolveAntigravityAsset("pinned", "linux_amd64_musl")).rejects.toThrow(
      /AntigravityCliChannel="latest"|ANTIGRAVITY_BIN/,
    );
  });

  it("never splits a known secret ending in a pattern prefix or drains held text across tool/plan/thought updates", async () => {
    const geminiHome = resolveAntigravityHome(stateDir);
    await fs.mkdir(geminiHome, { recursive: true });
    // Ends in 'a' (a 1-char prefix of 'AIza' / 'API_KEY') to exercise boundary straddling.
    const edgeSecret = "custom-value-a";
    await fs.writeFile(
      path.join(geminiHome, ANTIGRAVITY_MANAGED_AUTH_FILENAME),
      JSON.stringify({ method: "gemini-api-key", apiKey: edgeSecret }),
      { mode: 0o600 },
    );

    const aizaPart1 = "AIzaSyInterleavedFirst123456789";
    const aizaPart2 = "InterleavedSecondHalf9999";
    const interleavedBin = path.join(tmpDir, "interleavedSecretAgy.mjs");
    await fs.writeFile(
      interleavedBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        `const edge = ${JSON.stringify(edgeSecret)};`,
        `const aiza1 = ${JSON.stringify(aizaPart1)};`,
        `const aiza2 = ${JSON.stringify(aizaPart2)};`,
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-interleaved' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    // 1. Complete known secret ending in 'a' followed by '!' in reasoning and text.",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-edge', content: { type: 'text', text: 'Note ' + edge } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-edge', content: { type: 'text', text: '! done' } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'Key1=' + edge } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: '! Key2=' + aiza1 } } } });",
        "    // 2. Interleave tool_call, tool_call_update, plan, and thought between halves of AIza key.",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Check', kind: 'read', status: 'in_progress' } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'plan', entries: [{ content: 'Verify', status: 'completed', priority: 'medium' }] } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-mid', content: { type: 'text', text: 'still thinking' } } } });",
        "    // 3. Emit continuation of AIza key and another known secret split across tool_call.",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: aiza2 + ' Key3=' + edge.slice(0, 7) } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-2', title: 'Check 2', kind: 'read', status: 'completed' } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-interleaved', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: edge.slice(7) + '.' } } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: interleavedBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-interleaved",
      threadId: "thread-interleaved",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "inspect",
    });
    await waitForEvent(events, (e) => e.kind === "run.completed");

    const joinedText = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    const joinedReasoning = events
      .filter((e) => e.kind === "reasoning.delta" && e.data.native_item_id === "th-edge")
      .map((e) => String(e.data.delta))
      .join("");

    expect(joinedReasoning).toBe("Note [REDACTED]! done");
    expect(joinedReasoning).not.toContain(edgeSecret);
    expect(joinedText).toBe("Key1=[REDACTED]! Key2=[REDACTED] Key3=[REDACTED].");
    expect(joinedText).not.toContain(edgeSecret);
    expect(joinedText).not.toContain(aizaPart1);
    expect(joinedText).not.toContain(aizaPart2);
  });

  it("completes the turn when a late steer replies cancelled or -32800 after initial prompt finished", async () => {
    for (const mode of ["cancelled_result", "cancelled_error"] as const) {
      const binPath = path.join(tmpDir, `lateSteer_${mode}.mjs`);
      await fs.writeFile(
        binPath,
        [
          "#!/usr/bin/env node",
          'import { createInterface } from "node:readline";',
          "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
          `const mode = ${JSON.stringify(mode)};`,
          "let promptCount = 0;",
          "let firstPromptId = null;",
          "createInterface({ input: process.stdin }).on('line', (line) => {",
          "  if (!line.trim()) return;",
          "  const msg = JSON.parse(line);",
          "  if (msg.method === 'initialize') {",
          "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
          "  } else if (msg.method === 'session/new') {",
          "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-late-' + mode } });",
          "  } else if (msg.method === 'session/prompt') {",
          "    promptCount += 1;",
          "    if (promptCount === 1) {",
          "      firstPromptId = msg.id;",
          "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-late-' + mode, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished' } } } });",
          "    } else {",
          "      send({ jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'end_turn' } });",
          "      setTimeout(() => {",
          "        if (mode === 'cancelled_result') {",
          "          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });",
          "        } else {",
          "          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32800, message: 'Request cancelled' } });",
          "        }",
          "      }, 20);",
          "    }",
          "  }",
          "});",
        ].join("\n"),
        { mode: 0o755 },
      );

      const driver = createDriver({ binaryPath: binPath });
      const events: RunnerEventPayload[] = [];
      driver.setEventListener((ev) => events.push(ev));

      await driver.startTurn({
        runId: `run-late-${mode}`,
        threadId: `thread-late-${mode}`,
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspaceRoot,
        prompt: "start",
      });
      await waitForEvent(events, (e) => e.kind === "text.delta");
      await driver.steerTurn({
        runId: `run-late-${mode}`,
        threadId: `thread-late-${mode}`,
        message: "late steer",
      });

      const completed = await waitForEvent(events, (e) => e.kind === "run.completed");
      expect(completed.data.stop_reason).toBe("end_turn");
      expect(events.some((e) => e.kind === "run.interrupted")).toBe(false);
      expect(events.some((e) => e.kind === "run.failed")).toBe(false);
    }
  });

  it("fails closed on stream redactor buffer overflow for both text and reasoning streams", async () => {
    const geminiHome = resolveAntigravityHome(stateDir);
    await fs.mkdir(geminiHome, { recursive: true });
    const secretA = "custom-value-a";
    const secretRepeat = "zzzz";
    const secretOverlap = "zz-overlap-b";
    registerKnownSecret(secretRepeat);
    registerKnownSecret(secretOverlap);
    await fs.writeFile(
      path.join(geminiHome, ANTIGRAVITY_MANAGED_AUTH_FILENAME),
      JSON.stringify({ method: "gemini-api-key", apiKey: secretA }),
      { mode: 0o600 },
    );

    const overflowBin = path.join(tmpDir, "overflowRedactAgy.mjs");
    await fs.writeFile(
      overflowBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-overflow' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    // 1. Long non-secret prefix ('x4/0' + 16384 'x') + partial known secret across both reasoning and text.",
        "    const longNonSecret = 'x4/0' + 'x'.repeat(16384) + 'custom-value-';",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-overflow', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-1', content: { type: 'text', text: longNonSecret } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-overflow', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-1', content: { type: 'text', text: 'a! ' } } } });",
        "    // 2. Overlapping repeated secret ('zzzz') pushing boundary past 16384 while ending with partial 'zz-overlap-'.",
        "    const overlapChunk = 'head ' + 'z'.repeat(17001) + '-overlap-';",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-overflow', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-1', content: { type: 'text', text: overlapChunk } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-overflow', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-1', content: { type: 'text', text: 'b!' } } } });",
        "    // Same scenarios + genuine oversized 4/0 token in text stream.",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-overflow', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: longNonSecret } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-overflow', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'a! ' + overlapChunk } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-overflow', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'b! 4/0' + 'y'.repeat(17000) } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-overflow', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'SECRET_CONTINUATION done' } } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: overflowBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-overflow-redact",
      threadId: "thread-overflow-redact",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "test overflow",
    });
    await waitForEvent(events, (e) => e.kind === "run.completed");

    const joinedReasoning = events
      .filter((e) => e.kind === "reasoning.delta")
      .map((e) => String(e.data.delta))
      .join("");
    const joinedText = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");

    expect(joinedReasoning).not.toContain(secretA);
    expect(joinedReasoning).not.toContain(secretOverlap);
    expect(joinedReasoning).not.toContain(secretRepeat);
    expect(joinedText).not.toContain(secretA);
    expect(joinedText).not.toContain(secretOverlap);
    expect(joinedText).not.toContain(secretRepeat);
    expect(joinedText).not.toContain("SECRET_CONTINUATION");
    expect(joinedText).toContain("[REDACTED]");
    expect(joinedText.endsWith(" done")).toBe(true);
  });

  it("maps execute tool calls with status completed and non-zero exitCode to failed", () => {
    const ctx: AntigravityEventMapperContext = {
      threadId: "thread-exit",
      runId: "run-exit",
      nativeThreadId: "sess-exit",
      toolCalls: new Map(),
    };
    const nonZero = mapSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-fail-1",
        title: "npm test",
        kind: "execute",
        status: "completed",
        rawInput: { CommandLine: "npm test" },
        rawOutput: { combinedOutput: "FAIL", exitCode: 1 },
      },
      ctx,
    );
    expect(nonZero[0]?.data).toMatchObject({
      native_item_id: "cmd-fail-1",
      kind: "command",
      status: "failed",
      payload: {
        command: "npm test",
        exit_code: 1,
        output: "FAIL",
      },
    });

    const snakeNonZero = mapSessionUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-fail-2",
        title: "false",
        kind: "execute",
        status: "completed",
        rawOutput: { stdout: "", exit_code: 2 },
      },
      ctx,
    );
    expect(snakeNonZero[0]?.data).toMatchObject({
      native_item_id: "cmd-fail-2",
      kind: "command",
      status: "failed",
      payload: { exit_code: 2 },
    });

    const zeroExit = mapSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-ok-1",
        title: "true",
        kind: "execute",
        status: "completed",
        rawOutput: { combinedOutput: "ok", exitCode: 0 },
      },
      ctx,
    );
    expect(zeroExit[0]?.data).toMatchObject({
      native_item_id: "cmd-ok-1",
      kind: "command",
      status: "completed",
      payload: { exit_code: 0 },
    });
  });

  it("buildAntigravitySessionMeta gates eagerMcpServers on agy >= 1.5.26 and systemPrompt.append on capability", () => {
    const makeInit = (version?: string, append = false) => ({
      protocolVersion: 1,
      ...(version ? { agentInfo: { name: "agy", version } } : {}),
      ...(append
        ? { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : {}),
    });

    expect(
      buildAntigravitySessionMeta(makeInit(), { eagerMcpServers: ["bettermost"] }),
    ).toBeUndefined();
    expect(
      buildAntigravitySessionMeta(makeInit("1.5.25"), { eagerMcpServers: ["bettermost"] }),
    ).toBeUndefined();
    expect(
      buildAntigravitySessionMeta(makeInit("1.5.25", true), {
        systemPromptAppend: BETTERMOST_COWORK_INSTRUCTIONS,
        eagerMcpServers: ["bettermost"],
      }),
    ).toEqual({
      antigravity: {
        systemPrompt: { append: BETTERMOST_COWORK_INSTRUCTIONS },
      },
    });
    expect(
      buildAntigravitySessionMeta(makeInit("1.5.26"), { eagerMcpServers: ["bettermost"] }),
    ).toEqual({
      antigravity: {
        eagerMcpServers: ["bettermost"],
      },
    });
    expect(
      buildAntigravitySessionMeta(makeInit("1.5.30", true), {
        systemPromptAppend: BETTERMOST_COWORK_INSTRUCTIONS,
        eagerMcpServers: ["bettermost"],
      }),
    ).toEqual({
      antigravity: {
        systemPrompt: { append: BETTERMOST_COWORK_INSTRUCTIONS },
        eagerMcpServers: ["bettermost"],
      },
    });
  });

  it("sends _meta.antigravity eagerMcpServers and systemPrompt.append on session/new and session/load for agy >= 1.5.26", async () => {
    const logPath = path.join(tmpDir, "meta-1526.jsonl");
    const binPath = path.join(tmpDir, "metaAgy1526.mjs");
    await fs.writeFile(
      binPath,
      [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        `const logPath = ${JSON.stringify(logPath)};`,
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  appendFileSync(logPath, JSON.stringify(msg) + '\\n');",
        "  if (msg.method === 'initialize') {",
        "    // Omit mcpCapabilities.http to verify unadvertised HTTP MCP works like real agy 1.5.26.",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.26' }, agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-meta-1' } });",
        "  } else if (msg.method === 'session/load') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: {} });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: binPath });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // Fresh session/new with MCP.
    await driver.startTurn({
      runId: "run-meta-new",
      threadId: "thread-meta",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "hello",
      mcp: {
        serverName: "bettermost",
        url: "http://127.0.0.1:45555/mcp",
        bearerToken: "tok-meta-1",
      },
    });
    await waitForEvent(events, (e) => e.run_id === "run-meta-new" && e.kind === "run.completed");

    // Resumed session/load with MCP.
    await driver.startTurn({
      runId: "run-meta-load",
      threadId: "thread-meta",
      nativeThreadId: "sess-meta-1",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "again",
      mcp: {
        serverName: "bettermost",
        url: "http://127.0.0.1:45555/mcp",
        bearerToken: "tok-meta-2",
      },
    });
    await waitForEvent(events, (e) => e.run_id === "run-meta-load" && e.kind === "run.completed");

    const msgs = await readLogMessages(logPath);
    const sessionNew = msgs.find((m) => m.method === "session/new") as {
      params?: { _meta?: unknown; mcpServers?: unknown[] };
    };
    const sessionLoad = msgs.find((m) => m.method === "session/load") as {
      params?: { _meta?: unknown; mcpServers?: unknown[] };
    };
    const expectedMeta = {
      antigravity: {
        systemPrompt: { append: BETTERMOST_COWORK_INSTRUCTIONS },
        eagerMcpServers: ["bettermost"],
      },
    };
    expect(sessionNew?.params?._meta).toEqual(expectedMeta);
    expect(sessionNew?.params?.mcpServers).toHaveLength(1);
    expect(sessionLoad?.params?._meta).toEqual(expectedMeta);
    expect(sessionLoad?.params?.mcpServers).toHaveLength(1);
  });

  it("terminalizes open tool calls on interrupt and waits unrequested-cancel grace before interrupting vs failing on process exit", async () => {
    // Case A: Unrequested cancel where agent stays alive -> waits grace, terminalizes open tools as rejected, emits run.interrupted.
    const stayAliveBin = path.join(tmpDir, "unreqCancelAlive.mjs");
    await fs.writeFile(
      stayAliveBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.26' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-uc-alive' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-uc-alive', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-done', title: 'echo ok', kind: 'execute', status: 'completed', rawOutput: { exitCode: 0 } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-uc-alive', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-running', title: 'sleep 300', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'sleep 300' } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-uc-alive', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-pending', title: 'Read foo', kind: 'read', status: 'pending' } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });",
        "  }",
        "});",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const aliveDriver = createDriver({ binaryPath: stayAliveBin, unrequestedCancelGraceMs: 120 });
    const aliveEvents: RunnerEventPayload[] = [];
    aliveDriver.setEventListener((ev) => aliveEvents.push(ev));

    await aliveDriver.startTurn({
      runId: "run-uc-alive",
      threadId: "thread-uc-alive",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "run long tool",
    });
    const interrupted = await waitForEvent(aliveEvents, (e) => e.kind === "run.interrupted");
    expect(interrupted.kind).toBe("run.interrupted");
    expect(aliveEvents.some((e) => e.kind === "run.failed")).toBe(false);

    const terminalIdx = aliveEvents.findIndex((e) => e.kind === "run.interrupted");
    const runningUpdates = aliveEvents
      .slice(0, terminalIdx)
      .filter((e) => e.kind === "item.upsert" && e.data.native_item_id === "tc-running");
    const pendingUpdates = aliveEvents
      .slice(0, terminalIdx)
      .filter((e) => e.kind === "item.upsert" && e.data.native_item_id === "tc-pending");
    const doneUpdates = aliveEvents
      .slice(0, terminalIdx)
      .filter((e) => e.kind === "item.upsert" && e.data.native_item_id === "tc-done");
    expect(runningUpdates.at(-1)?.data.status).toBe("rejected");
    expect(pendingUpdates.at(-1)?.data.status).toBe("rejected");
    expect(doneUpdates).toHaveLength(1);
    expect(doneUpdates[0]?.data.status).toBe("completed");

    // Case B: Unrequested cancel followed immediately by process crash/exit -> emits run.failed and terminalizes open tools as failed.
    const crashingBin = path.join(tmpDir, "unreqCancelCrash.mjs");
    await fs.writeFile(
      crashingBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.26' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-uc-crash' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-uc-crash', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-crash', title: 'sleep 300', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'sleep 300' } } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });",
        "    setTimeout(() => process.exit(1), 40);",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const crashDriver = createDriver({ binaryPath: crashingBin, unrequestedCancelGraceMs: 2_000 });
    const crashEvents: RunnerEventPayload[] = [];
    crashDriver.setEventListener((ev) => crashEvents.push(ev));

    await crashDriver.startTurn({
      runId: "run-uc-crash",
      threadId: "thread-uc-crash",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "crash after cancel",
    });
    const failed = await waitForEvent(crashEvents, (e) => e.kind === "run.failed");
    expect(failed.data).toMatchObject({
      error_code: "antigravity_process_exited",
      error_class: "transport_error",
      retryable: true,
    });
    expect(crashEvents.some((e) => e.kind === "run.interrupted")).toBe(false);
    const crashFailIdx = crashEvents.findIndex((e) => e.kind === "run.failed");
    const crashToolUpdates = crashEvents
      .slice(0, crashFailIdx)
      .filter((e) => e.kind === "item.upsert" && e.data.native_item_id === "tc-crash");
    expect(crashToolUpdates.at(-1)?.data.status).toBe("failed");
  });

  it("extracts SQLite trajectory diagnostics on turn end and prevents reusing broken thinking.signature sessions", async () => {
    const geminiHome = resolveAntigravityHome(stateDir);
    const conversationsDir = path.join(geminiHome, "antigravity-acp", "conversations");
    await fs.mkdir(conversationsDir, { recursive: true });

    const logPath = path.join(tmpDir, "traj-driver.jsonl");
    const diagBin = path.join(tmpDir, "diagAgy.mjs");
    await fs.writeFile(
      diagBin,
      [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs";',
        'import { randomUUID } from "node:crypto";',
        'import { createInterface } from "node:readline";',
        'import * as path from "node:path";',
        'import * as sqlite from "node:sqlite";',
        `const logPath = ${JSON.stringify(logPath)};`,
        `const conversationsDir = ${JSON.stringify(conversationsDir)};`,
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "let currentSession = '';",
        "function writeStep(sessionId, idx, stepType, text) {",
        "  const db = new sqlite.DatabaseSync(path.join(conversationsDir, `${sessionId}.db`));",
        "  try {",
        "    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');",
        "    db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(idx, stepType, Buffer.from(text));",
        "  } finally { db.close(); }",
        "}",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  appendFileSync(logPath, JSON.stringify(msg) + '\\n');",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.26' }, agentCapabilities: { loadSession: true } } });",
        "  } else if (msg.method === 'session/new') {",
        "    currentSession = `sess-traj-${randomUUID()}`;",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: currentSession } });",
        "  } else if (msg.method === 'session/load') {",
        "    currentSession = msg.params.sessionId;",
        "    send({ jsonrpc: '2.0', id: msg.id, result: {} });",
        "  } else if (msg.method === 'session/prompt') {",
        "    const promptText = msg.params.prompt[0]?.text ?? '';",
        "    if (promptText === 'quota') {",
        "      writeStep(currentSession, 0, 17, 'Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [map[metadata:map[quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]');",
        "    } else if (promptText === 'broken-sig') {",
        "      writeStep(currentSession, 1, 17, 'Error 400, Message: {\"error\":{\"message\":\"messages.1.content.0.thinking.signature: Field required\"}}, Status: INVALID_ARGUMENT, Details: []');",
        "    }",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: diagBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // Turn 1: QUOTA_EXHAUSTED written to native SQLite DB despite end_turn.
    const started1 = await driver.startTurn({
      runId: "run-traj-quota",
      threadId: "thread-traj",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "quota",
    });
    const quotaFail = await waitForEvent(
      events,
      (e) => e.run_id === "run-traj-quota" && e.kind === "run.failed",
    );
    expect(quotaFail.data).toMatchObject({
      error_code: "antigravity_quota_exhausted",
      error_class: "usage_limit",
      retryable: true,
      reset_at: "2026-11-09T01:05:00.000Z",
      thread_disposition: "reusable",
    });
    expect(String(quotaFail.data.error_message)).toContain("2026-11-09T01:05:00.000Z");

    // Turn 2: INVALID_THINKING_SIGNATURE marks the native session broken.
    const brokenSessionId = started1.nativeThreadId!;
    await driver.startTurn({
      runId: "run-traj-sig",
      threadId: "thread-traj",
      nativeThreadId: brokenSessionId,
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "broken-sig",
    });
    const sigFail = await waitForEvent(
      events,
      (e) => e.run_id === "run-traj-sig" && e.kind === "run.failed",
    );
    expect(sigFail.data).toMatchObject({
      error_code: "antigravity_invalid_thinking_signature",
      thread_disposition: "broken",
      session_broken: true,
      retryable: true,
    });

    // Turn 3: Re-passing the broken nativeThreadId must NOT call session/load on it; starts fresh session instead.
    const started3 = await driver.startTurn({
      runId: "run-traj-recover",
      threadId: "thread-traj",
      nativeThreadId: brokenSessionId,
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "fresh-ok",
    });
    const startedEv3 = await waitForEvent(
      events,
      (e) => e.run_id === "run-traj-recover" && e.kind === "run.started",
    );
    await waitForEvent(events, (e) => e.run_id === "run-traj-recover" && e.kind === "run.completed");
    expect(started3.nativeThreadId).not.toBe(brokenSessionId);
    expect(startedEv3.data).toMatchObject({
      session_lost: true,
      previous_native_thread_id: brokenSessionId,
    });

    const msgs = await readLogMessages(logPath);
    const loadCalls = msgs.filter((m) => m.method === "session/load");
    // Only Turn 2 should have attempted session/load; Turn 3 bypassed the broken session.
    expect(loadCalls).toHaveLength(1);
  });

  it("discovers per-model thought_level during probe when default model has none and updates cache on live model switch", async () => {
    const probeSwitchLogPath = path.join(tmpDir, "effort-discovery.jsonl");
    const effortBin = path.join(tmpDir, "effortDiscoveryAgy.mjs");
    await fs.writeFile(
      effortBin,
      [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        `const logPath = ${JSON.stringify(probeSwitchLogPath)};`,
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "const modelOptions = [",
        "  { value: 'model-no-think', name: 'No Think Default' },",
        "  { value: 'model-with-think', name: 'Think Model' },",
        "  { value: 'model-late-think', name: 'Late Think Model' },",
        "];",
        "let mode = process.env.EFFORT_TEST_MODE || 'probe';",
        "function configFor(modelId) {",
        "  const base = { id: 'model', category: 'model', type: 'select', currentValue: modelId, options: modelOptions };",
        "  if (modelId === 'model-with-think') {",
        "    return [base, { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }];",
        "  }",
        "  if (modelId === 'model-late-think' && mode === 'live') {",
        "    return [base, { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'max', options: [{ value: 'medium', name: 'Medium' }, { value: 'max', name: 'Max' }] }];",
        "  }",
        "  return [base];",
        "}",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  appendFileSync(logPath, JSON.stringify(msg) + '\\n');",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.26' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-effort', configOptions: configFor('model-no-think') } });",
        "  } else if (msg.method === 'session/set_config_option') {",
        "    if (msg.params.configId === 'model') {",
        "      if (mode === 'probe' && msg.params.value === 'model-late-think') {",
        "        // Simulate transient failure during probe so model-late-think is not observed yet.",
        "        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'temporary error' } });",
        "      } else {",
        "        send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configFor(msg.params.value) } });",
        "      }",
        "    } else {",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });",
        "    }",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    // Phase 1: probe() discovers thought_level for model-with-think even though default model-no-think has none,
    // and restores default model at the end.
    const driver = createDriver({
      binaryPath: effortBin,
      extraEnv: { EFFORT_TEST_MODE: "probe" },
    });
    const snap = await driver.probe();
    expect(snap.models).toEqual([
      {
        id: "model-no-think",
        display_name: "No Think Default",
        supports_reasoning: true,
        is_default: true,
      },
      {
        id: "model-with-think",
        display_name: "Think Model",
        supports_reasoning: true,
        supported_efforts: ["low", "high"],
        default_effort: "high",
      },
      {
        id: "model-late-think",
        display_name: "Late Think Model",
        supports_reasoning: true,
      },
    ]);

    const probeMsgs = await readLogMessages(probeSwitchLogPath);
    const probeSwitches = probeMsgs
      .filter((m) => m.method === "session/set_config_option")
      .map((m) => (m.params as { value?: string })?.value);
    expect(probeSwitches).toEqual(["model-with-think", "model-late-think", "model-no-think"]);

    // Phase 2: live session switches to model-late-think which reveals thought_level options;
    // driver updates cached model capabilities (omitting default_effort since live currentValue is a thread choice).
    const liveDriver = createDriver({
      binaryPath: effortBin,
      extraEnv: { EFFORT_TEST_MODE: "live" },
    });
    // Seed cachedModels from an initial probe where model-late-think wasn't switched yet by overriding env on driver?
    // Even simpler: run probe first (all models learned), then test live switch directly on `driver` by swapping mode via file!
    expect(liveDriver.getCachedModels()).toEqual([]);

    // Run live startTurn on `liveDriver` switching from default `model-no-think` -> `model-late-think` with effort `medium`.
    const events: RunnerEventPayload[] = [];
    liveDriver.setEventListener((ev) => events.push(ev));
    await liveDriver.startTurn({
      runId: "run-live-effort",
      threadId: "thread-live-effort",
      model: "model-late-think",
      reasoningEffort: "medium",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "think medium",
    });
    await waitForEvent(events, (e) => e.kind === "run.completed");

    expect(liveDriver.getCachedModelEfforts("model-no-think")).toBeNull();
    expect(liveDriver.getCachedModelEfforts("model-late-think")).toEqual({
      supportedEfforts: ["medium", "max"],
    });
    const lateModel = liveDriver.getCachedModels().find((m) => m.id === "model-late-think");
    expect(lateModel).toMatchObject({
      id: "model-late-think",
      supported_efforts: ["medium", "max"],
    });
    expect(lateModel?.default_effort).toBeUndefined();

    // Verify thought_level was actually applied during the turn.
    const allMsgs = await readLogMessages(probeSwitchLogPath);
    const thoughtSet = allMsgs.find(
      (m) =>
        m.method === "session/set_config_option" &&
        (m.params as { configId?: string; value?: string })?.configId === "thought_level" &&
        (m.params as { configId?: string; value?: string })?.value === "medium",
    );
    expect(thoughtSet).toBeDefined();
  });

  it("reports idle state accurately and does not interrupt active turns on idle_timeout unloadThread", async () => {
    const slowBin = path.join(tmpDir, "slowIdleAgy.mjs");
    await fs.writeFile(
      slowBin,
      [
        "#!/usr/bin/env node",
        'import { createInterface } from "node:readline";',
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.5.25' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-agy-idle' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    setTimeout(() => {",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "    }, 120);",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = createDriver({ binaryPath: slowBin });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run-agy-idle",
      threadId: "thread-agy-idle",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspaceRoot,
      prompt: "work",
    });

    expect(driver.hasActiveTurns()).toBe(true);
    await driver.unloadThread({ threadId: "thread-agy-idle", reason: "idle_timeout" });
    expect(await driver.releaseIdleSession()).toBe(false);

    await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(driver.hasActiveTurns()).toBe(false);
    expect(await driver.hasPendingBackgroundWork()).toBe(false);
    expect(await driver.releaseIdleSession()).toBe(true);
  });

  it("defaults idleTimeoutMs to 30 minutes and ignores forwarded child subagent tool updates", () => {
    const driver = new AntigravityDriver({
      binaryPath: fakeAgy,
      stateDir,
      workspaceRoot,
      processLedger,
    });
    expect(driver.idleTimeoutMs).toBe(ANTIGRAVITY_IDLE_TIMEOUT_MS);
    expect(driver.idleTimeoutMs).toBe(30 * 60 * 1_000);

    const rootSession = "11111111-1111-4111-8111-111111111111";
    const childSession = "22222222-2222-4222-8222-222222222222";
    expect(antigravityChildToolSessionId(`${childSession}:call_1`, rootSession)).toBe(childSession);
    expect(antigravityChildToolSessionId(`${rootSession}:call_1`, rootSession)).toBeUndefined();
    expect(antigravityChildToolSessionId("plain_call_id", rootSession)).toBeUndefined();
    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: rootSession,
        update: { sessionUpdate: "tool_call", toolCallId: `${childSession}:call_1` },
      }),
    ).toBe(true);
    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: rootSession,
        update: { sessionUpdate: "agent_message_chunk", toolCallId: `${childSession}:call_1` },
      }),
    ).toBe(false);
  });
});
