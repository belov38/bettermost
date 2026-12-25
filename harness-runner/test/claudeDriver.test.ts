import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SteerNotDeliveredError } from "../src/core/driver.js";
import {
  CLAUDE_RESUME_PROMPT,
  ClaudeDriver,
  isClaudeAccountAuthenticated,
  mapClaudePermissionMode,
  type ClaudeQueryFn,
  type ClaudeQueryHandle,
  type ClaudeQueryInvocation,
} from "../src/drivers/claude/claudeDriver.js";
import type { RunnerEventPayload } from "../src/protocol/types.js";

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
    }, 10);
  });
}

function makeMockQueryHandle(
  generator: AsyncGenerator<Record<string, unknown>, void>,
  hooks?: {
    onInterrupt?: () => Promise<void> | void;
    onClose?: () => void;
    onBackgroundTasks?: (toolUseId?: string) => Promise<boolean> | boolean;
  },
): ClaudeQueryHandle {
  const handle = generator as unknown as ClaudeQueryHandle;
  (handle as unknown as Record<string, unknown>).interrupt = async () => {
    await hooks?.onInterrupt?.();
    return undefined;
  };
  (handle as unknown as Record<string, unknown>).close = () => {
    hooks?.onClose?.();
  };
  if (hooks?.onBackgroundTasks) {
    (handle as unknown as Record<string, unknown>).backgroundTasks = async (toolUseId?: string) =>
      Boolean(await hooks.onBackgroundTasks!(toolUseId));
  }
  return handle;
}

describe("mapClaudePermissionMode", () => {
  it("maps interactionMode and runtimeMode to Claude Agent SDK permission options", () => {
    expect(mapClaudePermissionMode("plan", "full-access")).toEqual({
      permissionMode: "plan",
    });
    expect(mapClaudePermissionMode("default", "full-access")).toEqual({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });
    expect(mapClaudePermissionMode("default", "auto-accept-edits")).toEqual({
      permissionMode: "acceptEdits",
    });
    expect(mapClaudePermissionMode("default", "approval-required")).toEqual({
      permissionMode: "default",
    });
    expect(mapClaudePermissionMode("default", "auto")).toEqual({
      permissionMode: "auto",
    });
  });
});

describe("ClaudeDriver", () => {
  let tmpDir: string;
  let driver: ClaudeDriver;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-claude-test-"));
  });

  afterEach(async () => {
    if (driver) {
      await driver.shutdown();
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("probe() returns unavailable without throwing when claude binary is missing, and detects API key or config-dir credentials when installed", async () => {
    const missingDriver = new ClaudeDriver({
      binaryPath: "/nonexistent/claude-binary-does-not-exist",
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      workspaceRoot: tmpDir,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/tester" },
    });
    const unavailable = await missingDriver.probe();
    expect(unavailable.driverKind).toBe("claude");
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.models).toEqual([]);

    const unauthDriver = new ClaudeDriver({
      binaryPath: "claude",
      claudeConfigDir: path.join(tmpDir, "claude-unauth"),
      workspaceRoot: tmpDir,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/tester" },
      probeCliVersionFn: async () => "2.1.10",
      queryFn: () => ({
        async *[Symbol.asyncIterator]() {},
        async interrupt() {},
        close() {},
      }),
    });
    const unauth = await unauthDriver.probe();
    expect(unauth.status).toBe("ready");
    expect(unauth.version).toBe("2.1.10");
    expect(unauth.authStatus).toBe("unauthenticated");
    expect(unauth.models).toEqual([]);

    // Fresh Claude CLI 2.x returns { tokenSource: "none", apiProvider: "firstParty" } when unauthenticated.
    // probe() MUST NOT treat sentinel "none" values as authenticated.
    const sentinelNoneDriver = new ClaudeDriver({
      binaryPath: "claude",
      claudeConfigDir: path.join(tmpDir, "claude-unauth-sentinel"),
      workspaceRoot: tmpDir,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/tester" },
      probeCliVersionFn: async () => "2.1.10",
      queryFn: () => ({
        async *[Symbol.asyncIterator]() {},
        async interrupt() {},
        close() {},
        async initializationResult() {
          return {
            account: { tokenSource: "none", apiProvider: "firstParty" },
            models: [
              { value: "opus", displayName: "Opus", description: "Opus 5.5 · Best for complex tasks" },
            ],
          };
        },
      }),
    });
    const unauthSentinel = await sentinelNoneDriver.probe();
    expect(unauthSentinel.status).toBe("ready");
    expect(unauthSentinel.authStatus).toBe("unauthenticated");
    expect(unauthSentinel.capabilities.authSource).toBe("none");
    expect(unauthSentinel.models).toHaveLength(1);

    // Direct checks on isClaudeAccountAuthenticated helper across all AccountInfo shapes
    expect(isClaudeAccountAuthenticated({ tokenSource: "none", apiProvider: "firstParty" })).toBe(false);
    expect(isClaudeAccountAuthenticated({ tokenSource: "none", apiKeySource: "none", apiProvider: "firstParty" })).toBe(false);
    expect(isClaudeAccountAuthenticated({ tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" })).toBe(true);
    expect(isClaudeAccountAuthenticated({ tokenSource: "oauth", email: "user@example.com", apiProvider: "firstParty" })).toBe(true);
    expect(isClaudeAccountAuthenticated({ apiProvider: "bedrock" })).toBe(true);

    const apiKeyDriver = new ClaudeDriver({
      binaryPath: "claude",
      claudeConfigDir: path.join(tmpDir, "claude-apikey"),
      workspaceRoot: tmpDir,
      baseEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/tester",
        ANTHROPIC_API_KEY: "sk-ant-test",
      },
      probeCliVersionFn: async () => "2.1.10",
      queryFn: () => ({
        async *[Symbol.asyncIterator]() {},
        async interrupt() {},
        close() {},
        async initializationResult() {
          return {
            account: { tokenSource: "ANTHROPIC_API_KEY" },
            models: [
              { value: "default", displayName: "Default (recommended)", description: "Use the default model" },
              { value: "opus", displayName: "Opus", description: "Opus 5.5 · Best for complex tasks", supportsAdaptiveThinking: true },
              { value: "sonnet", displayName: "Sonnet", description: "Sonnet 5.5 · Efficient for routine tasks", supportsEffort: true },
            ],
          };
        },
      }),
    });
    const authApi = await apiKeyDriver.probe();
    expect(authApi.status).toBe("ready");
    expect(authApi.authStatus).toBe("authenticated");
    expect(authApi.models).toEqual([
      {
        id: "opus",
        display_name: "Opus 5.5",
        supports_reasoning: true,
        supported_efforts: ["low", "medium", "high", "max"],
      },
      {
        id: "sonnet",
        display_name: "Sonnet 5.5",
        supports_reasoning: true,
        supported_efforts: ["low", "medium", "high", "max"],
      },
    ]);

    // settings.json env.ANTHROPIC_AUTH_TOKEN inside CLAUDE_CONFIG_DIR marks authenticated
    const settingsDir = path.join(tmpDir, "claude-settings-auth");
    await fs.mkdir(settingsDir, { recursive: true });
    await fs.writeFile(
      path.join(settingsDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example", ANTHROPIC_AUTH_TOKEN: "tok-proxy" } }),
      "utf8",
    );
    const settingsAuthDriver = new ClaudeDriver({
      binaryPath: "claude",
      claudeConfigDir: settingsDir,
      workspaceRoot: tmpDir,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/tester" },
      probeCliVersionFn: async () => "2.1.10",
      queryFn: () => ({
        async *[Symbol.asyncIterator]() {},
        async interrupt() {},
        close() {},
      }),
    });
    const authFromSettings = await settingsAuthDriver.probe();
    expect(authFromSettings.authStatus).toBe("authenticated");

    // Credentials file inside CLAUDE_CONFIG_DIR also marks authenticated
    const credDir = path.join(tmpDir, "claude-oauth");
    await fs.mkdir(credDir, { recursive: true });
    await fs.writeFile(
      path.join(credDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
      "utf8",
    );
    const oauthDriver = new ClaudeDriver({
      binaryPath: "claude",
      claudeConfigDir: credDir,
      workspaceRoot: tmpDir,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/tester" },
      probeCliVersionFn: async () => "2.1.10",
      queryFn: () => ({
        async *[Symbol.asyncIterator]() {},
        async interrupt() {},
        close() {},
      }),
    });
    const authOauth = await oauthDriver.probe();
    expect(authOauth.authStatus).toBe("authenticated");

    // CLAUDE_CODE_OAUTH_TOKEN env var also marks authenticated (#19)
    const oauthEnvDriver = new ClaudeDriver({
      binaryPath: "claude",
      claudeConfigDir: path.join(tmpDir, "claude-oauth-env"),
      workspaceRoot: tmpDir,
      baseEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/tester",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-tok-123",
      },
      probeCliVersionFn: async () => "2.1.10",
      queryFn: () => ({
        async *[Symbol.asyncIterator]() {},
        async interrupt() {},
        close() {},
      }),
    });
    const authOauthEnv = await oauthEnvDriver.probe();
    expect(authOauthEnv.authStatus).toBe("authenticated");
  });

  it("streams text.delta, reasoning.delta/done, redacted tool_call item.upsert, usage, and preserves HOME with CLAUDE_CONFIG_DIR", async () => {
    const invocations: ClaudeQueryInvocation[] = [];
    const mockQuery: ClaudeQueryFn = (params) => {
      invocations.push(params);
      async function* stream() {
        yield {
          type: "system",
          subtype: "init",
          session_id: "claude_sess_1",
        };
        yield {
          type: "stream_event",
          session_id: "claude_sess_1",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          },
        };
        yield {
          type: "stream_event",
          session_id: "claude_sess_1",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Step 1: inspect files." },
          },
        };
        yield {
          type: "stream_event",
          session_id: "claude_sess_1",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: "sig_abc" },
          },
        };
        yield {
          type: "stream_event",
          session_id: "claude_sess_1",
          event: {
            type: "content_block_stop",
            index: 0,
          },
        };
        yield {
          type: "assistant",
          session_id: "claude_sess_1",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_1",
                name: "Bash",
                input: {
                  command: "curl -H 'Authorization: Bearer secret_abc123' https://api.example.com",
                  api_key: "sk-ant-should-redact",
                },
              },
            ],
          },
        };
        yield {
          type: "user",
          session_id: "claude_sess_1",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: "Done with token Bearer secret_abc123",
                is_error: false,
              },
            ],
          },
        };
        yield {
          type: "stream_event",
          session_id: "claude_sess_1",
          event: {
            type: "content_block_delta",
            index: 1,
            delta: { type: "text_delta", text: "Hello " },
          },
        };
        yield {
          type: "stream_event",
          session_id: "claude_sess_1",
          event: {
            type: "content_block_delta",
            index: 1,
            delta: { type: "text_delta", text: "world!" },
          },
        };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_sess_1",
          result: "Hello world!",
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            cache_read_input_tokens: 25,
            cache_creation_input_tokens: 10,
          },
        };
      }
      return makeMockQueryHandle(stream());
    };

    const configDir = path.join(tmpDir, "isolated-claude");
    driver = new ClaudeDriver({
      binaryPath: "claude",
      claudeConfigDir: configDir,
      workspaceRoot: tmpDir,
      baseEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/original-user",
        ANTHROPIC_API_KEY: "sk-ant-valid",
        CLAUDECODE: "1",
        BETTERMOST_RUNNER_TOKEN: "bm-secret-token",
        BETTERMOST_SERVER_URL: "https://internal.example",
      },
      queryFn: mockQuery,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();
    await driver.startTurn({
      runId: "run_1",
      threadId: "th_1",
      model: "claude-sonnet-4-5",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Say hello",
    });

    const completed = await waitForEvent(events, (e) => e.kind === "run.completed");

    // Verify env isolation (CLAUDE_CONFIG_DIR isolated, HOME preserved, secrets + CLAUDECODE stripped)
    expect(invocations).toHaveLength(1);
    const sdkOpts = invocations[0]!.options!;
    expect(sdkOpts.env?.HOME).toBe("/home/original-user");
    expect(sdkOpts.env?.CLAUDE_CONFIG_DIR).toBe(configDir);
    expect(sdkOpts.env?.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(sdkOpts.env?.BETTERMOST_SERVER_URL).toBeUndefined();
    expect(sdkOpts.env?.CLAUDECODE).toBeUndefined();
    expect(sdkOpts.permissionMode).toBe("bypassPermissions");
    expect(sdkOpts.allowDangerouslySkipPermissions).toBe(true);
    expect(sdkOpts.includePartialMessages).toBe(true);
    expect(sdkOpts.model).toBe("claude-sonnet-4-5");

    // Verify streamed events
    expect(events.some((e) => e.kind === "run.started" && e.native_thread_id === "claude_sess_1")).toBe(true);
    expect(
      events
        .filter((e) => e.kind === "reasoning.delta")
        .map((e) => e.data.delta)
        .join(""),
    ).toBe("Step 1: inspect files.");
    expect(
      events.some(
        (e) =>
          e.kind === "reasoning.done" &&
          e.data.summary === "Step 1: inspect files." &&
          e.data.signature === "sig_abc",
      ),
    ).toBe(true);
    expect(
      events
        .filter((e) => e.kind === "text.delta")
        .map((e) => e.data.delta)
        .join(""),
    ).toBe("Hello world!");

    // Verify tool_call item.upsert lifecycle & secret redaction
    const toolRunning = events.find(
      (e) => e.kind === "item.upsert" && e.data.native_item_id === "toolu_1" && e.data.status === "running",
    );
    expect(toolRunning).toBeDefined();
    expect(JSON.stringify(toolRunning?.data)).not.toContain("secret_abc123");
    expect(JSON.stringify(toolRunning?.data)).not.toContain("sk-ant-should-redact");

    const toolDone = events.find(
      (e) => e.kind === "item.upsert" && e.data.native_item_id === "toolu_1" && e.data.status === "completed",
    );
    expect(toolDone).toBeDefined();
    expect(JSON.stringify(toolDone?.data)).not.toContain("secret_abc123");

    // Verify usage
    expect(completed.native_thread_id).toBe("claude_sess_1");
    expect(completed.data.usage).toEqual({
      input_tokens: 100,
      output_tokens: 40,
      cached_input_tokens: 25,
      total_tokens: 175,
    });
  });

  it("handles canUseTool approvals (allow/deny + strict runId/threadId/status checks) and AskUserQuestion round-trip", async () => {
    const toolResults: Array<{ toolName: string; result: unknown }> = [];

    const mockQuery: ClaudeQueryFn = (params) => {
      const canUseTool = params.options!.canUseTool!;
      const controller = params.options!.abortController!;
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_sess_req" };

        const bashRes = await canUseTool(
          "Bash",
          { command: "npm test", secret_token: "hide_me" },
          {
            signal: controller.signal,
            toolUseID: "toolu_bash_1",
            requestId: "req_sdk_1",
            title: "Run tests",
          },
        );
        toolResults.push({ toolName: "Bash", result: bashRes });

        const denyRes = await canUseTool(
          "Write",
          { file_path: "/etc/hosts", content: "bad" },
          {
            signal: controller.signal,
            toolUseID: "toolu_write_2",
            requestId: "req_sdk_2",
          },
        );
        toolResults.push({ toolName: "Write", result: denyRes });

        const askInput = {
          questions: [
            {
              header: "Deploy env",
              question: "Which environment should we deploy to?",
              options: [
                { label: "Staging", description: "Deploy to staging cluster" },
                { label: "Production", description: "Deploy to production cluster" },
              ],
              multiSelect: false,
            },
          ],
        };
        const askRes = await canUseTool("AskUserQuestion", askInput, {
          signal: controller.signal,
          toolUseID: "toolu_ask_3",
          requestId: "req_sdk_3",
        });
        toolResults.push({ toolName: "AskUserQuestion", result: askRes });

        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_sess_req",
          result: "All done",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_req",
      threadId: "th_req",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Run checks and ask env",
    });

    const bashOpened = await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_bash_1",
    );
    expect(bashOpened.data.kind).toBe("approval");
    expect(JSON.stringify(bashOpened.data.payload)).not.toContain("hide_me");

    // Cross-run and wrong-status rejection must fail without consuming pending request
    await expect(
      driver.respondRequest({
        requestId: "r_bad",
        runId: "run_other",
        threadId: "th_req",
        nativeRequestId: "toolu_bash_1",
        status: "approved",
        response: {},
      }),
    ).rejects.toThrow();

    await expect(
      driver.respondRequest({
        requestId: "r_bad_status",
        runId: "run_req",
        threadId: "th_req",
        nativeRequestId: "toolu_bash_1",
        status: "answered",
        response: {},
      }),
    ).rejects.toThrow();

    // Approve Bash
    await driver.respondRequest({
      requestId: "r_1",
      runId: "run_req",
      threadId: "th_req",
      nativeRequestId: "toolu_bash_1",
      status: "approved",
      response: { decision: "accept" },
    });

    // Reject Write
    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_write_2",
    );
    await driver.respondRequest({
      requestId: "r_2",
      runId: "run_req",
      threadId: "th_req",
      nativeRequestId: "toolu_write_2",
      status: "rejected",
      response: { reason: "Do not touch /etc/hosts" },
    });

    // Answer AskUserQuestion
    const askOpened = await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_ask_3",
    );
    expect(askOpened.data.kind).toBe("user_input");
    const askPayload = askOpened.data.payload as {
      questions: Array<{ id: string; header: string; question: string; options: unknown[]; multiSelect: boolean }>;
    };
    expect(askPayload.questions).toHaveLength(1);
    expect(askPayload.questions[0]!.header).toBe("Deploy env");
    expect(askPayload.questions[0]!.question).toBe("Which environment should we deploy to?");

    await driver.respondRequest({
      requestId: "r_3",
      runId: "run_req",
      threadId: "th_req",
      nativeRequestId: "toolu_ask_3",
      status: "answered",
      response: {
        answers: {
          "Which environment should we deploy to?": { selected: ["Staging"] },
        },
      },
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");

    expect(toolResults[0]).toMatchObject({
      toolName: "Bash",
      result: { behavior: "allow" },
    });
    expect(toolResults[1]).toMatchObject({
      toolName: "Write",
      result: { behavior: "deny", message: "Do not touch /etc/hosts" },
    });
    expect(toolResults[2]).toMatchObject({
      toolName: "AskUserQuestion",
      result: {
        behavior: "allow",
        updatedInput: {
          answers: {
            "Which environment should we deploy to?": "Staging",
          },
        },
      },
    });
  });

  it("interruptTurn immediately denies pending canUseTool promises, emits request.expired, calls query.interrupt(), and emits run.interrupted", async () => {
    let interruptCalled = false;
    let canUseToolResolved: unknown;

    const mockQuery: ClaudeQueryFn = (params) => {
      const canUseTool = params.options!.canUseTool!;
      const controller = params.options!.abortController!;
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_sess_int" };
        canUseToolResolved = await canUseTool(
          "Bash",
          { command: "sleep 60" },
          {
            signal: controller.signal,
            toolUseID: "toolu_hang",
            requestId: "req_hang",
          },
        );
        // Simulate SDK terminating with error/abort after tool denial
        yield {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          session_id: "claude_sess_int",
          errors: ["Interrupted by user"],
        };
      }
      return makeMockQueryHandle(stream(), {
        onInterrupt: () => {
          interruptCalled = true;
        },
      });
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_int",
      threadId: "th_int",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Run slow command",
    });

    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_hang",
    );

    await driver.interruptTurn({ runId: "run_int", threadId: "th_int", reason: "user_stop" });

    await waitForEvent(events, (e) => e.kind === "request.expired" && e.data.native_request_id === "toolu_hang");
    await waitForEvent(events, (e) => e.kind === "run.interrupted");

    expect(interruptCalled).toBe(true);
    expect(canUseToolResolved).toMatchObject({ behavior: "deny" });
  });

  it("resumes existing nativeThreadId and recovers cleanly with handoff when SDK reports lost session, but fails on transient errors", async () => {
    const seenResumes: Array<string | undefined> = [];
    const seenPrompts: string[] = [];

    const mockQuery: ClaudeQueryFn = (params) => {
      seenResumes.push(params.options?.resume);
      async function* stream() {
        if (typeof params.prompt !== "string") {
          const iter = params.prompt[Symbol.asyncIterator]();
          const first = await iter.next();
          if (!first.done) {
            seenPrompts.push(String(first.value.message.content));
          }
        }
        if (params.options?.resume === "stale_session_404") {
          throw new Error("No conversation found with session ID: stale_session_404");
        }
        if (params.options?.resume === "rate_limited_session") {
          throw new Error("429 Rate limit exceeded");
        }
        yield { type: "system", subtype: "init", session_id: "claude_sess_fresh" };
        yield {
          type: "stream_event",
          session_id: "claude_sess_fresh",
          event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Recovered!" } },
        };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_sess_fresh",
          result: "Recovered!",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // 1. Lost session -> retries without resume, injects handoff, emits session_lost flag in run.started, completes
    await driver.startTurn({
      runId: "run_lost",
      threadId: "th_lost",
      nativeThreadId: "stale_session_404",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Continue work",
      handoff: {
        reason: "session_lost",
        summary: "Earlier we refactored billing.",
        recent_turns: [{ role: "user", content: "Refactor billing" }],
      },
    });

    await waitForEvent(events, (e) => e.run_id === "run_lost" && e.kind === "run.completed");
    expect(seenResumes).toEqual(["stale_session_404", undefined]);
    expect(seenPrompts[1]).toContain("Earlier we refactored billing.");
    expect(seenPrompts[1]).toContain("Continue work");
    const startedLost = events.find((e) => e.run_id === "run_lost" && e.kind === "run.started");
    expect(startedLost?.native_thread_id).toBe("claude_sess_fresh");
    expect(startedLost?.data.session_lost).toBe(true);

    // 2. Transient rate limit error without handoff -> fails instead of wiping session
    await driver.startTurn({
      runId: "run_transient",
      threadId: "th_transient",
      nativeThreadId: "rate_limited_session",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Keep going",
    });

    const failed = await waitForEvent(
      events,
      (e) => e.run_id === "run_transient" && e.kind === "run.failed",
    );
    expect(String(failed.data.error_message)).toContain("Rate limit");
  });

  it("supports steerTurn via streaming input queue and rejects steer when run is inactive, and cleans up on unloadThread", async () => {
    const receivedMessages: string[] = [];
    const receivedUuids: string[] = [];

    const mockQuery: ClaudeQueryFn = (params) => {
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_sess_steer" };
        if (typeof params.prompt !== "string") {
          for await (const msg of params.prompt) {
            const text = String(msg.message.content);
            receivedMessages.push(text);
            if (msg.uuid) receivedUuids.push(msg.uuid);
            yield {
              type: "stream_event",
              session_id: "claude_sess_steer",
              event: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: `ACK:${text}|` },
              },
            };
            if (receivedMessages.length >= 2) {
              break;
            }
          }
        }
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_sess_steer",
          user_message_uuids: receivedUuids,
          queued_turn_count: 0,
          result: "Done",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_steer",
      threadId: "th_steer",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Initial prompt",
    });

    await waitForEvent(events, (e) => e.kind === "run.started");
    await driver.steerTurn({
      runId: "run_steer",
      threadId: "th_steer",
      message: "Also check edge cases",
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(receivedMessages).toEqual(["Initial prompt", "Also check edge cases"]);

    // Steer after completion must reject cleanly
    await expect(
      driver.steerTurn({ runId: "run_steer", threadId: "th_steer", message: "Too late" }),
    ).rejects.toBeInstanceOf(SteerNotDeliveredError);

    await driver.unloadThread({ threadId: "th_steer", nativeThreadId: "claude_sess_steer" });
  });

  // Shape captured from Claude Code 2.1.337 resuming a session whose background shell was stopped.
  it("waits for the user's answer when a resumed session first settles a background task notification", async () => {
    const mockQuery: ClaudeQueryFn = (params) => {
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_sess_bg" };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_sess_bg",
          origin: { kind: "task-notification" },
          num_turns: 0,
          queued_turn_count: 0,
          result: "",
        };
        if (typeof params.prompt === "string") return;
        for await (const msg of params.prompt) {
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "claude_sess_bg",
            user_message_uuids: [msg.uuid],
            queued_turn_count: 0,
            result: "The real answer",
          };
        }
      }
      return makeMockQueryHandle(stream());
    };
    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_bg",
      threadId: "th_bg",
      nativeThreadId: "claude_sess_bg",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "What next?",
    });

    const completed = await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(completed.data.final_text).toBe("The real answer");
  });

  it("emits run.failed on is_error result and cancels active turn + expires pending approval on unloadThread", async () => {
    let callCount = 0;
    const mockQuery: ClaudeQueryFn = (params) => {
      callCount += 1;
      const canUseTool = params.options!.canUseTool!;
      const controller = params.options!.abortController!;
      if (callCount === 1) {
        async function* failStream() {
          yield { type: "system", subtype: "init", session_id: "claude_err_1" };
          yield {
            type: "result",
            subtype: "error_max_turns",
            is_error: true,
            session_id: "claude_err_1",
            errors: ["Max turns reached with Bearer secret_xyz999"],
          };
        }
        return makeMockQueryHandle(failStream());
      }
      async function* unloadStream() {
        yield { type: "system", subtype: "init", session_id: "claude_unload_1" };
        await canUseTool(
          "Bash",
          { command: "echo wait" },
          { signal: controller.signal, toolUseID: "toolu_unload", requestId: "req_unload" },
        );
      }
      return makeMockQueryHandle(unloadStream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_err",
      threadId: "th_err",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Fail please",
    });
    const failed = await waitForEvent(
      events,
      (e) => e.run_id === "run_err" && e.kind === "run.failed",
    );
    expect(failed.data.error_code).toBe("error_max_turns");
    expect(String(failed.data.error_message)).not.toContain("secret_xyz999");

    await driver.startTurn({
      runId: "run_unload",
      threadId: "th_unload",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Wait on approval",
    });
    await waitForEvent(
      events,
      (e) => e.run_id === "run_unload" && e.kind === "request.opened",
    );
    await driver.unloadThread({ threadId: "th_unload" });
    await waitForEvent(
      events,
      (e) => e.run_id === "run_unload" && e.kind === "request.expired",
    );
    await waitForEvent(
      events,
      (e) => e.run_id === "run_unload" && e.kind === "run.interrupted",
    );
  });

  it("waits for all accepted steerTurn results before emitting run.completed (#2)", async () => {
    const receivedPrompts: string[] = [];
    let releaseFirstResult!: () => void;
    const firstResultGate = new Promise<void>((r) => {
      releaseFirstResult = r;
    });

    const mockQuery: ClaudeQueryFn = (params) => {
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_sess_steer2" };
        if (typeof params.prompt !== "string") {
          const iter = params.prompt[Symbol.asyncIterator]();
          const first = await iter.next();
          if (!first.done) {
            receivedPrompts.push(String(first.value.message.content));
            yield {
              type: "stream_event",
              session_id: "claude_sess_steer2",
              event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Turn1 " } },
            };
            await firstResultGate;
            // First result arrives BEFORE the steer turn runs (real Claude CLI 0.3.336 behavior)
            yield {
              type: "result",
              subtype: "success",
              is_error: false,
              session_id: "claude_sess_steer2",
              user_message_uuid: first.value.uuid,
              queued_turn_count: 1,
              result: "Turn1 ",
            };
          }
          const second = await iter.next();
          if (!second.done) {
            receivedPrompts.push(String(second.value.message.content));
            yield {
              type: "stream_event",
              session_id: "claude_sess_steer2",
              event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Turn2Steered" } },
            };
            yield {
              type: "result",
              subtype: "success",
              is_error: false,
              session_id: "claude_sess_steer2",
              user_message_uuid: second.value.uuid,
              queued_turn_count: 0,
              result: "Turn2Steered",
            };
          }
        }
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_steer_wait",
      threadId: "th_steer_wait",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "First prompt",
    });

    await waitForEvent(events, (e) => e.kind === "text.delta" && e.data.delta === "Turn1 ");
    await driver.steerTurn({
      runId: "run_steer_wait",
      threadId: "th_steer_wait",
      message: "Steer follow-up",
    });
    releaseFirstResult();

    await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(receivedPrompts).toEqual(["First prompt", "Steer follow-up"]);
    const allText = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(allText).toBe("Turn1 Turn2Steered");
    const completed = events.filter((e) => e.kind === "run.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]!.data.final_text).toBe("Turn1 Turn2Steered");
  });

  it("forces destination:'session' on acceptForSession suggestions and honors suppressAlwaysAllowRule (#8)", async () => {
    const capturedResults: Array<{ toolName: string; result: Record<string, unknown> }> = [];
    const mockQuery: ClaudeQueryFn = (params) => {
      const canUseTool = params.options!.canUseTool!;
      const controller = params.options!.abortController!;
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_sess_perm" };
        const res1 = await canUseTool(
          "Bash",
          { command: "ls" },
          {
            signal: controller.signal,
            toolUseID: "toolu_scope_1",
            requestId: "req_scope_1",
            suggestions: [
              {
                type: "addRules",
                rules: [{ toolName: "Bash", ruleContent: "ls" }],
                behavior: "allow",
                destination: "userSettings",
              },
              {
                type: "addRules",
                rules: [{ toolName: "Read" }],
                behavior: "allow",
                destination: "projectSettings",
              },
            ],
          },
        );
        capturedResults.push({ toolName: "Bash1", result: res1 as Record<string, unknown> });

        const res2 = await canUseTool(
          "Bash",
          { command: "rm -rf /tmp/foo" },
          {
            signal: controller.signal,
            toolUseID: "toolu_suppressed_2",
            requestId: "req_suppressed_2",
            suppressAlwaysAllowRule: true,
            suggestions: [
              {
                type: "addRules",
                rules: [{ toolName: "Bash" }],
                behavior: "allow",
                destination: "projectSettings",
              },
            ],
          },
        );
        capturedResults.push({ toolName: "Bash2", result: res2 as Record<string, unknown> });

        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_sess_perm",
          result: "ok",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_scope",
      threadId: "th_scope",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Check permissions",
    });

    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_scope_1",
    );
    await driver.respondRequest({
      requestId: "r_s1",
      runId: "run_scope",
      threadId: "th_scope",
      nativeRequestId: "toolu_scope_1",
      status: "approved",
      response: { decision: "acceptForSession" },
    });

    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_suppressed_2",
    );
    await driver.respondRequest({
      requestId: "r_s2",
      runId: "run_scope",
      threadId: "th_scope",
      nativeRequestId: "toolu_suppressed_2",
      status: "approved",
      response: { decision: "acceptForSession" },
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");

    const updatedPerms1 = capturedResults[0]!.result.updatedPermissions as Array<{
      destination: string;
    }>;
    expect(updatedPerms1).toHaveLength(2);
    expect(updatedPerms1.every((p) => p.destination === "session")).toBe(true);

    // When suppressAlwaysAllowRule is true, updatedPermissions MUST be omitted!
    expect(capturedResults[1]!.result.updatedPermissions).toBeUndefined();
  });

  it("handles terminal_reason (aborted_streaming), unexpected EOF without result, and distinct reasoning item IDs across messages (#14, #15)", async () => {
    let call = 0;
    const mockQuery: ClaudeQueryFn = () => {
      call += 1;
      if (call === 1) {
        // 1. Two assistant messages with thinking at index 0 -> distinct native_item_id; ends with terminal_reason: aborted_streaming
        async function* s1() {
          yield { type: "system", subtype: "init", session_id: "claude_tr_1" };
          yield {
            type: "stream_event",
            session_id: "claude_tr_1",
            event: { type: "message_start", message: { id: "msg_a1" } },
          };
          yield {
            type: "stream_event",
            session_id: "claude_tr_1",
            event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
          };
          yield {
            type: "stream_event",
            session_id: "claude_tr_1",
            event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Thought 1" } },
          };
          yield { type: "stream_event", session_id: "claude_tr_1", event: { type: "content_block_stop", index: 0 } };

          yield {
            type: "stream_event",
            session_id: "claude_tr_1",
            event: { type: "message_start", message: { id: "msg_a2" } },
          };
          yield {
            type: "stream_event",
            session_id: "claude_tr_1",
            event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
          };
          yield {
            type: "stream_event",
            session_id: "claude_tr_1",
            event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Thought 2" } },
          };
          yield { type: "stream_event", session_id: "claude_tr_1", event: { type: "content_block_stop", index: 0 } };

          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            terminal_reason: "aborted_streaming",
            session_id: "claude_tr_1",
            result: "",
          };
        }
        return makeMockQueryHandle(s1());
      }

      // 2. Unexpected EOF without result message -> MUST emit run.failed, NOT run.completed!
      async function* s2() {
        yield { type: "system", subtype: "init", session_id: "claude_eof_1" };
        yield {
          type: "stream_event",
          session_id: "claude_eof_1",
          event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial..." } },
        };
      }
      return makeMockQueryHandle(s2());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_tr",
      threadId: "th_tr",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Think twice then abort",
    });
    await waitForEvent(events, (e) => e.run_id === "run_tr" && e.kind === "run.interrupted");
    expect(events.some((e) => e.run_id === "run_tr" && e.kind === "run.completed")).toBe(false);

    const reasoningItems = events.filter(
      (e) => e.run_id === "run_tr" && e.kind === "item.upsert" && e.data.kind === "reasoning",
    );
    expect(reasoningItems).toHaveLength(2);
    expect(reasoningItems[0]!.data.native_item_id).not.toBe(reasoningItems[1]!.data.native_item_id);

    await driver.startTurn({
      runId: "run_eof",
      threadId: "th_eof",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Drop mid-stream",
    });
    const eofFailed = await waitForEvent(
      events,
      (e) => e.run_id === "run_eof" && e.kind === "run.failed",
    );
    expect(eofFailed.data.error_code).toBe("claude_unexpected_eof");
    expect(events.some((e) => e.run_id === "run_eof" && e.kind === "run.completed")).toBe(false);
  });

  it("emits run.failed (claude_steer_incomplete) if stream hits EOF after early result with unanswered accepted steer (#5)", async () => {
    let releaseEarlyResult!: () => void;
    const gate = new Promise<void>((r) => {
      releaseEarlyResult = r;
    });

    const mockQuery: ClaudeQueryFn = (params) => {
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_steer_eof" };
        if (typeof params.prompt !== "string") {
          const iter = params.prompt[Symbol.asyncIterator]();
          const first = await iter.next();
          if (!first.done) {
            yield {
              type: "stream_event",
              session_id: "claude_steer_eof",
              event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "FirstOnly" } },
            };
            await gate;
            // First turn finishes with queued_turn_count: 1, then stream unexpectedly hits EOF before steer runs!
            yield {
              type: "result",
              subtype: "success",
              is_error: false,
              session_id: "claude_steer_eof",
              user_message_uuid: first.value.uuid,
              queued_turn_count: 1,
              result: "FirstOnly",
            };
          }
        }
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_steer_eof",
      threadId: "th_steer_eof",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Initial",
    });

    await waitForEvent(events, (e) => e.kind === "text.delta" && e.data.delta === "FirstOnly");
    await driver.steerTurn({
      runId: "run_steer_eof",
      threadId: "th_steer_eof",
      message: "Unanswered steer",
    });
    releaseEarlyResult();

    const failed = await waitForEvent(
      events,
      (e) => e.run_id === "run_steer_eof" && e.kind === "run.failed",
    );
    expect(failed.data.error_code).toBe("claude_steer_incomplete");
    expect(events.some((e) => e.run_id === "run_steer_eof" && e.kind === "run.completed")).toBe(
      false,
    );
  });

  it("propagates per-turn mcp_url and bmrt_ via mcpServers over initialize delivery without leaking tokens into env", async () => {
    const capturedOptions: Array<Record<string, unknown>> = [];
    const mockQuery: ClaudeQueryFn = (params) => {
      capturedOptions.push((params.options ?? {}) as Record<string, unknown>);
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_mcp_sess" };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_mcp_sess",
          result: "ok",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg-mcp"),
      baseEnv: {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: "sk-ant-test-mcp",
        BETTERMOST_RUNNER_TOKEN: "bmr_top_secret_must_never_leak_claude",
      },
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    const scopedToken = "bmrt_claudeturn.signature1234567890";
    const mcpUrl = "https://chat.example.com/api/v4/harness/mcp";

    await driver.startTurn({
      runId: "run_claude_mcp_1",
      threadId: "th_claude_mcp",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Search channel",
      mcp: { url: mcpUrl, bearerToken: scopedToken, serverName: "bettermost" },
    });
    await waitForEvent(events, (e) => e.run_id === "run_claude_mcp_1" && e.kind === "run.completed");

    expect(capturedOptions).toHaveLength(1);
    const opts1 = capturedOptions[0]!;
    expect(opts1.mcpServersDelivery).toBe("initialize");
    expect(opts1.mcpServers).toEqual({
      bettermost: {
        type: "http",
        url: mcpUrl,
        headers: { Authorization: `Bearer ${scopedToken}` },
      },
    });
    const env1 = (opts1.env ?? {}) as Record<string, string | undefined>;
    expect(env1.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(Object.values(env1).some((v) => typeof v === "string" && v.includes("bmrt_"))).toBe(
      false,
    );

    // Subsequent turn without mcp omits mcpServers completely (no token carry-over)
    await driver.startTurn({
      runId: "run_claude_mcp_2",
      threadId: "th_claude_mcp",
      nativeThreadId: "claude_mcp_sess",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Follow up without MCP",
    });
    await waitForEvent(events, (e) => e.run_id === "run_claude_mcp_2" && e.kind === "run.completed");
    expect(capturedOptions[1]!.mcpServers).toBeUndefined();
    expect(capturedOptions[0]!.systemPrompt).toMatchObject({
      type: "preset",
      preset: "claude_code",
    });
    expect(String((capturedOptions[0]!.systemPrompt as { append?: string }).append)).toContain(
      "html_render",
    );
    expect(capturedOptions[1]!.systemPrompt).toBeUndefined();
  });

  it("auto-approves subsequent normal tool calls in the same turn after acceptForSession while still prompting on AskUserQuestion", async () => {
    const capturedResults: Array<{ toolName: string; behavior: string }> = [];

    const mockQuery: ClaudeQueryFn = ({ options }) => {
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_sess_thread_allow" };
        const canUseTool = options?.canUseTool!;
        const controller = new AbortController();

        const res1 = await canUseTool(
          "Bash",
          { command: "echo first" },
          { signal: controller.signal, toolUseID: "toolu_allow_1", requestId: "req_allow_1" },
        );
        capturedResults.push({ toolName: "Bash", behavior: String((res1 as { behavior?: string } | null)?.behavior ?? "") });

        // Subsequent normal tool call should be auto-approved immediately with no second request.opened!
        const res2 = await canUseTool(
          "mcp__bettermost__html_render",
          { title: "Widget", html: "<div>ok</div>" },
          { signal: controller.signal, toolUseID: "toolu_allow_2", requestId: "req_allow_2" },
        );
        capturedResults.push({ toolName: "mcp__bettermost__html_render", behavior: String((res2 as { behavior?: string } | null)?.behavior ?? "") });

        // AskUserQuestion must still prompt the user!
        const res3 = await canUseTool(
          "AskUserQuestion",
          { questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] },
          { signal: controller.signal, toolUseID: "toolu_ask_3", requestId: "req_ask_3" },
        );
        capturedResults.push({ toolName: "AskUserQuestion", behavior: String((res3 as { behavior?: string } | null)?.behavior ?? "") });

        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_sess_thread_allow",
          result: "done",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg-thread-allow"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_thread_allow",
      threadId: "th_thread_allow",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Build widget",
    });

    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_allow_1",
    );
    await driver.respondRequest({
      requestId: "r_allow_1",
      runId: "run_thread_allow",
      threadId: "th_thread_allow",
      nativeRequestId: "toolu_allow_1",
      status: "approved",
      response: { decision: "acceptForSession" },
    });

    // Should jump straight to AskUserQuestion without opening a request for toolu_allow_2
    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_ask_3",
    );
    expect(
      events.some((e) => e.kind === "request.opened" && e.data.native_request_id === "toolu_allow_2"),
    ).toBe(false);

    await driver.respondRequest({
      requestId: "r_ask_3",
      runId: "run_thread_allow",
      threadId: "th_thread_allow",
      nativeRequestId: "toolu_ask_3",
      status: "answered",
      response: { answers: { "Proceed?": "Yes" } },
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(capturedResults).toEqual([
      { toolName: "Bash", behavior: "allow" },
      { toolName: "mcp__bettermost__html_render", behavior: "allow" },
      { toolName: "AskUserQuestion", behavior: "allow" },
    ]);
  });

  it("backgrounds a foreground Bash command as soon as a steer arrives, with bounded retries (T3 Code #62921)", async () => {
    vi.useFakeTimers();
    try {
      const moves: Array<string | undefined> = [];
      const capturedUserMessages: Array<{ content: unknown; priority?: string; uuid?: string }> = [];
      const yieldQueue: Array<Record<string, unknown>> = [];
      let notifyYield: (() => void) | undefined;
      let finishStream = false;

      const pushSdkFrame = (frame: Record<string, unknown>) => {
        yieldQueue.push(frame);
        notifyYield?.();
        notifyYield = undefined;
      };

      const mockQuery: ClaudeQueryFn = (params) => {
        // Drain incoming user messages in background to capture priority & uuid
        if (typeof params.prompt !== "string") {
          const iter = params.prompt[Symbol.asyncIterator]();
          void (async () => {
            while (true) {
              const next = await iter.next();
              if (next.done) break;
              capturedUserMessages.push({
                content: next.value.message.content,
                ...(next.value.priority ? { priority: next.value.priority } : {}),
                ...(next.value.uuid ? { uuid: next.value.uuid } : {}),
              });
            }
          })();
        }

        async function* stream() {
          while (!finishStream || yieldQueue.length > 0) {
            if (yieldQueue.length === 0) {
              await new Promise<void>((resolve) => {
                notifyYield = resolve;
              });
              continue;
            }
            yield yieldQueue.shift()!;
          }
        }
        return makeMockQueryHandle(stream(), {
          onBackgroundTasks: (toolUseId) => {
            moves.push(toolUseId);
            // Simulate first call racing task registration, second call succeeding
            return moves.length === 2;
          },
        });
      };

      driver = new ClaudeDriver({
        workspaceRoot: tmpDir,
        claudeConfigDir: path.join(tmpDir, "cfg-steer-bg"),
        queryFn: mockQuery,
      });
      const events: RunnerEventPayload[] = [];
      driver.setEventListener((ev) => events.push(ev));

      await driver.startTurn({
        runId: "run_steer_bg",
        threadId: "th_steer_bg",
        runtimeMode: "auto",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Run slow curl",
      });

      pushSdkFrame({ type: "system", subtype: "init", session_id: "claude_sess_bg" });
      await vi.advanceTimersByTimeAsync(0);

      pushSdkFrame({
        type: "assistant",
        session_id: "claude_sess_bg",
        parent_tool_use_id: null,
        message: {
          id: "msg_bash_1",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_slow_bash",
              name: "Bash",
              input: { command: "curl http://127.0.0.1:9/hang" },
            },
            {
              type: "tool_use",
              id: "toolu_already_bg",
              name: "Bash",
              input: { command: "sleep 60", run_in_background: true },
            },
            {
              type: "tool_use",
              id: "toolu_read_file",
              name: "Read",
              input: { file_path: "README.md" },
            },
          ],
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(moves).toEqual([]);

      await driver.steerTurn({
        runId: "run_steer_bg",
        threadId: "th_steer_bg",
        message: "Codeword: PELICAN",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedUserMessages[1]?.priority).toBe("next");

      // First attempt fires right away (returns false: Claude has not registered the task yet)
      expect(moves).toEqual(["toolu_slow_bash"]);

      // 1s later -> retry fires and returns true
      await vi.advanceTimersByTimeAsync(1_000);
      expect(moves).toEqual(["toolu_slow_bash", "toolu_slow_bash"]);

      // Further time passes -> no additional retries after returning true
      await vi.advanceTimersByTimeAsync(5_000);
      expect(moves).toEqual(["toolu_slow_bash", "toolu_slow_bash"]);

      // Complete turn cleanly
      pushSdkFrame({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "claude_sess_bg",
        user_message_uuids: capturedUserMessages.map((m) => m.uuid).filter(Boolean),
        queued_turn_count: 0,
        result: "Got PELICAN",
      });
      finishStream = true;
      notifyYield?.();
      await vi.advanceTimersByTimeAsync(10);

      expect(events.some((e) => e.run_id === "run_steer_bg" && e.kind === "run.completed")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a streaming message to end before backgrounding its commands for a steer (T3 Code #62921)", async () => {
    vi.useFakeTimers();
    try {
      const moves: Array<string | undefined> = [];
      const frames: Array<Record<string, unknown>> = [];
      let wake: (() => void) | undefined;
      let finished = false;
      const push = (frame: Record<string, unknown>) => {
        frames.push({ session_id: "claude_sess_stream", ...frame });
        wake?.();
      };
      const streamEvent = (event: Record<string, unknown>) =>
        push({ type: "stream_event", parent_tool_use_id: null, event });
      const mockQuery: ClaudeQueryFn = () => {
        async function* stream() {
          while (!finished) {
            const frame = frames.shift();
            if (frame) yield frame;
            else await new Promise<void>((resolve) => (wake = resolve));
          }
        }
        return makeMockQueryHandle(stream(), {
          onBackgroundTasks: (toolUseId) => {
            moves.push(toolUseId);
            return true;
          },
        });
      };
      driver = new ClaudeDriver({
        workspaceRoot: tmpDir,
        claudeConfigDir: path.join(tmpDir, "cfg-steer-streaming"),
        queryFn: mockQuery,
      });
      driver.setEventListener(() => {});
      const ids = { runId: "run_steer_stream", threadId: "th_steer_stream" };
      await driver.startTurn({
        ...ids,
        runtimeMode: "auto",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Run two commands",
      });
      push({ type: "system", subtype: "init" });
      streamEvent({ type: "message_start", message: { id: "msg_1" } });
      streamEvent({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_streaming", name: "Bash", input: {} },
      });
      await vi.advanceTimersByTimeAsync(0);

      await driver.steerTurn({ ...ids, message: "Hurry up" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(moves).toEqual([]);

      streamEvent({ type: "message_stop" });
      await vi.advanceTimersByTimeAsync(0);
      expect(moves).toEqual(["toolu_streaming"]);
      await driver.interruptTurn(ids);
      finished = true;
      wake?.();
      await vi.advanceTimersByTimeAsync(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips or stops steer backgrounding when Claude already read the steer, when tool finishes, on interrupt, or after retry window", async () => {
    vi.useFakeTimers();
    try {
      const moves: Array<string | undefined> = [];
      const capturedUuids: string[] = [];
      const yieldQueue: Array<Record<string, unknown>> = [];
      let notifyYield: (() => void) | undefined;
      let finishStream = false;

      const pushSdkFrame = (frame: Record<string, unknown>) => {
        yieldQueue.push(frame);
        notifyYield?.();
        notifyYield = undefined;
      };

      const mockQuery: ClaudeQueryFn = (params) => {
        if (typeof params.prompt !== "string") {
          const iter = params.prompt[Symbol.asyncIterator]();
          void (async () => {
            while (true) {
              const next = await iter.next();
              if (next.done) break;
              if (next.value.uuid) capturedUuids.push(next.value.uuid);
            }
          })();
        }
        async function* stream() {
          while (!finishStream || yieldQueue.length > 0) {
            if (yieldQueue.length === 0) {
              await new Promise<void>((resolve) => {
                notifyYield = resolve;
              });
              continue;
            }
            yield yieldQueue.shift()!;
          }
        }
        return makeMockQueryHandle(stream(), {
          onBackgroundTasks: (toolUseId) => {
            moves.push(toolUseId);
            return false;
          },
        });
      };

      driver = new ClaudeDriver({
        workspaceRoot: tmpDir,
        claudeConfigDir: path.join(tmpDir, "cfg-steer-cancel"),
        queryFn: mockQuery,
      });
      const events: RunnerEventPayload[] = [];
      driver.setEventListener((ev) => events.push(ev));

      await driver.startTurn({
        runId: "run_steer_cancel",
        threadId: "th_steer_cancel",
        runtimeMode: "auto",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Start agent",
      });

      pushSdkFrame({ type: "system", subtype: "init", session_id: "claude_sess_cancel" });
      pushSdkFrame({
        type: "assistant",
        session_id: "claude_sess_cancel",
        parent_tool_use_id: null,
        message: {
          id: "msg_agent_1",
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_agent_1", name: "Agent", input: { prompt: "explore" } }],
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);

      // Steer 1 is read before the first retry
      await driver.steerTurn({
        runId: "run_steer_cancel",
        threadId: "th_steer_cancel",
        message: "Steer read early",
      });
      await vi.advanceTimersByTimeAsync(500);
      const steer1Uuid = capturedUuids[1]!;
      expect(steer1Uuid).toBeTruthy();

      pushSdkFrame({
        type: "command_lifecycle",
        command_uuid: steer1Uuid,
        state: "started",
        session_id: "claude_sess_cancel",
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(moves).toEqual(["toolu_agent_1"]);
      moves.length = 0;

      // Steer 2 stays unread -> retries bounded to 15s window
      await driver.steerTurn({
        runId: "run_steer_cancel",
        threadId: "th_steer_cancel",
        message: "Steer bounded retry",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(moves).toEqual(["toolu_agent_1"]);

      // Advance 25s (> 15s window): retries must stop once retry window expires
      await vi.advanceTimersByTimeAsync(25_000);
      const countAfterWindow = moves.length;
      expect(countAfterWindow).toBe(15);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(moves.length).toBe(countAfterWindow);

      // A later task_started for a second tool must NOT reopen toolu_agent_1's expired window
      // for the same unread steer (only the new tool gets scheduled).
      pushSdkFrame({
        type: "system",
        subtype: "task_started",
        task_id: "task_bash_b",
        tool_use_id: "toolu_bash_b",
        description: "Second foreground task",
        is_backgrounded: false,
        session_id: "claude_sess_cancel",
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const movesForA = moves.filter((id) => id === "toolu_agent_1");
      const movesForB = moves.filter((id) => id === "toolu_bash_b");
      expect(movesForA.length).toBe(countAfterWindow);
      expect(movesForB.length).toBeGreaterThanOrEqual(2);

      // Interrupt cleanly
      await driver.interruptTurn({ runId: "run_steer_cancel", threadId: "th_steer_cancel" });
      finishStream = true;
      notifyYield?.();
      await vi.advanceTimersByTimeAsync(10);
      expect(events.some((e) => e.run_id === "run_steer_cancel" && e.kind === "run.interrupted")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("isolates stderr per attempt and terminates a child acquired before queryFn throws", async () => {
    const cliPath = path.join(tmpDir, "fake-claude-start-throw.sh");
    await fs.writeFile(cliPath, "#!/bin/sh\nexec /bin/sleep 60\n", { mode: 0o755 });

    let attempt = 0;
    let firstAttemptStderr: NodeJS.ReadableStream | null = null;
    const spawnedPids: number[] = [];

    const mockQuery: ClaudeQueryFn = (params) => {
      attempt += 1;
      const spawnFn = params.options?.spawnClaudeCodeProcess;
      expect(spawnFn).toBeDefined();

      if (attempt === 1) {
        const child = spawnFn!({
          command: cliPath,
          args: [],
          cwd: tmpDir,
          env: { ...process.env, PATH: "/usr/bin:/bin" },
          signal: params.options!.abortController!.signal,
        }) as unknown as { pid?: number; stderr?: NodeJS.ReadableStream | null };
        if (child.pid) spawnedPids.push(child.pid);
        firstAttemptStderr = child.stderr ?? null;
        throw new Error("No conversation found with session ID: stale_sess_stderr");
      }

      // Simulate late stderr arriving on attempt 1's stream after attempt 2 started
      firstAttemptStderr?.emit("data", "STALE_ATTEMPT_1_STDERR_LEAK");

      async function* failFreshStream() {
        throw new Error("Fresh attempt boom");
      }
      return makeMockQueryHandle(failFreshStream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg-stderr-isolation"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_stderr_iso",
      threadId: "th_stderr_iso",
      nativeThreadId: "stale_sess_stderr",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Continue",
    });

    const failed = await waitForEvent(
      events,
      (e) => e.run_id === "run_stderr_iso" && e.kind === "run.failed",
    );
    expect(attempt).toBe(2);
    expect(String(failed.data.error_message)).toContain("Fresh attempt boom");
    expect(String(failed.data.error_message)).not.toContain("STALE_ATTEMPT_1_STDERR_LEAK");

    // Child acquired by attempt 1 before queryFn threw must have been terminated
    if (process.platform !== "win32" && spawnedPids.length > 0) {
      const pid = spawnedPids[0]!;
      const deadline = Date.now() + 5_000;
      let alive = true;
      while (Date.now() < deadline && alive) {
        try {
          process.kill(pid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ESRCH") {
            alive = false;
          }
        }
      }
      expect(alive).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32")("waits for the previous CLI of a session to exit before resuming it (T3 Code #62600)", async () => {
    const cliPath = path.join(tmpDir, "fake-claude-slow-exit.sh");
    // Takes a moment to exit after SIGTERM, like a CLI flushing its transcript.
    await fs.writeFile(
      cliPath,
      "#!/bin/sh\ntrap '/bin/sleep 0.5; exit 0' TERM\nwhile :; do /bin/sleep 0.05; done\n",
      { mode: 0o755 },
    );

    let firstPid: number | undefined;
    let firstAliveAtResume: boolean | undefined;
    let calls = 0;
    const mockQuery: ClaudeQueryFn = (params) => {
      calls += 1;
      if (calls === 1) {
        const child = params.options!.spawnClaudeCodeProcess!({
          command: cliPath,
          args: [],
          cwd: tmpDir,
          env: { ...process.env, PATH: "/usr/bin:/bin" },
          signal: params.options!.abortController!.signal,
        }) as unknown as { pid?: number };
        firstPid = child.pid;
      } else {
        try {
          process.kill(firstPid!, 0);
          firstAliveAtResume = true;
        } catch {
          firstAliveAtResume = false;
        }
      }
      async function* stream() {
        // Let the fake CLI install its SIGTERM trap before the turn ends.
        if (calls === 1) await new Promise((r) => setTimeout(r, 500));
        yield { type: "system", subtype: "init", session_id: "slow_exit_sess" };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "slow_exit_sess",
          result: "ok",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg-slow-exit"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    const base = {
      threadId: "th_slow_exit",
      runtimeMode: "auto" as const,
      interactionMode: "default" as const,
      cwd: tmpDir,
    };
    await driver.startTurn({ ...base, runId: "run_slow_exit_1", prompt: "First" });
    await waitForEvent(events, (e) => e.run_id === "run_slow_exit_1" && e.kind === "run.completed");
    expect(firstPid).toBeDefined();

    await driver.startTurn({
      ...base,
      runId: "run_slow_exit_2",
      nativeThreadId: "slow_exit_sess",
      prompt: "Second",
    });
    await waitForEvent(events, (e) => e.run_id === "run_slow_exit_2" && e.kind === "run.completed");
    expect(calls).toBe(2);
    expect(firstAliveAtResume).toBe(false);
  });

  it("uses a non-empty resume prompt when continuing an existing nativeThreadId with an empty prompt", async () => {
    const seenPrompts: string[] = [];
    const mockQuery: ClaudeQueryFn = (params) => {
      async function* stream() {
        if (typeof params.prompt !== "string") {
          const iter = params.prompt[Symbol.asyncIterator]();
          const first = await iter.next();
          if (!first.done) {
            seenPrompts.push(String(first.value.message.content));
          }
        }
        yield { type: "system", subtype: "init", session_id: params.options?.resume ?? "fresh_sess" };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: params.options?.resume ?? "fresh_sess",
          result: "Resumed ok",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg-resume-prompt"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // Empty prompt on resume -> CLAUDE_RESUME_PROMPT
    await driver.startTurn({
      runId: "run_resume_empty",
      threadId: "th_resume_empty",
      nativeThreadId: "existing_claude_session",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "",
    });
    await waitForEvent(events, (e) => e.run_id === "run_resume_empty" && e.kind === "run.completed");

    // Whitespace-only prompt on resume -> CLAUDE_RESUME_PROMPT
    await driver.startTurn({
      runId: "run_resume_ws",
      threadId: "th_resume_ws",
      nativeThreadId: "existing_claude_session",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "   \n\t  ",
    });
    await waitForEvent(events, (e) => e.run_id === "run_resume_ws" && e.kind === "run.completed");

    // Non-empty prompt on resume -> preserved verbatim
    await driver.startTurn({
      runId: "run_resume_text",
      threadId: "th_resume_text",
      nativeThreadId: "existing_claude_session",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Check line 42",
    });
    await waitForEvent(events, (e) => e.run_id === "run_resume_text" && e.kind === "run.completed");

    expect(seenPrompts).toEqual([
      CLAUDE_RESUME_PROMPT,
      CLAUDE_RESUME_PROMPT,
      "Check line 42",
    ]);
  });

  it("preserves provider error text on failed WebSearch and tool results even when tool_use_result omits the error", async () => {
    const webSearchError =
      "<tool_use_error>Error: Cannot specify both allowed_domains and blocked_domains in the same request</tool_use_error>";
    const mockQuery: ClaudeQueryFn = () => {
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_sess_ws_err" };
        yield {
          type: "assistant",
          session_id: "claude_sess_ws_err",
          message: {
            id: "msg_ws_1",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_ws_1",
                name: "WebSearch",
                input: {
                  query: "release notes",
                  allowed_domains: ["github.com"],
                  blocked_domains: ["example.com"],
                },
              },
              {
                type: "tool_use",
                id: "toolu_ws_2",
                name: "WebSearch",
                input: { query: "structured empty results" },
              },
            ],
          },
        };
        // Case 1: tool_use_result omitted; error lives in block.content
        yield {
          type: "user",
          session_id: "claude_sess_ws_err",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_ws_1",
                is_error: true,
                content: webSearchError,
              },
            ],
          },
        };
        // Case 2: tool_use_result has structured metadata without error text while block.content carries the error
        yield {
          type: "user",
          session_id: "claude_sess_ws_err",
          tool_use_result: { query: "structured empty results", results: [] },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_ws_2",
                is_error: true,
                content: [
                  {
                    type: "text",
                    text: "<tool_use_error>Error: WebSearch failed with Bearer sk-ant-leak123</tool_use_error>",
                  },
                ],
              },
            ],
          },
        };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_sess_ws_err",
          result: "Done",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg-ws-err"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_ws_err",
      threadId: "th_ws_err",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Search the web",
    });

    await waitForEvent(events, (e) => e.run_id === "run_ws_err" && e.kind === "run.completed");

    const ws1 = events.find(
      (e) =>
        e.kind === "item.upsert" &&
        e.data.native_item_id === "toolu_ws_1" &&
        e.data.status === "failed",
    );
    expect(ws1).toBeDefined();
    const ws1Payload = ws1!.data.payload as Record<string, unknown>;
    expect(ws1Payload.is_error).toBe(true);
    expect(ws1Payload.error).toBe(
      "Error: Cannot specify both allowed_domains and blocked_domains in the same request",
    );
    expect(JSON.stringify(ws1Payload.result)).toContain(
      "Cannot specify both allowed_domains and blocked_domains",
    );

    const ws2 = events.find(
      (e) =>
        e.kind === "item.upsert" &&
        e.data.native_item_id === "toolu_ws_2" &&
        e.data.status === "failed",
    );
    expect(ws2).toBeDefined();
    const ws2Payload = ws2!.data.payload as Record<string, unknown>;
    expect(ws2Payload.is_error).toBe(true);
    expect(String(ws2Payload.error)).toContain("Error: WebSearch failed");
    expect(String(ws2Payload.error)).not.toContain("sk-ant-leak123");
    expect(ws2Payload.result).toMatchObject({
      query: "structured empty results",
      results: [],
    });
    expect(String((ws2Payload.result as Record<string, unknown>).error)).toContain(
      "Error: WebSearch failed",
    );
    expect(JSON.stringify(ws2Payload)).not.toContain("sk-ant-leak123");
  });

  it("preserves nativeThreadId on failed turn start and confirmed-session errors without wiping the session", async () => {
    let invocationCount = 0;
    const mockQuery: ClaudeQueryFn = (params) => {
      invocationCount += 1;
      if (params.options?.resume === "large_sess_sync_fail") {
        throw new Error("connect ECONNREFUSED 127.0.0.1:443");
      }
      async function* stream() {
        // Confirmed resumed session emits system/init, then an unrelated MCP/tool error mentions "session not found"
        yield { type: "system", subtype: "init", session_id: "large_sess_confirmed" };
        yield {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          session_id: "large_sess_confirmed",
          errors: ["Upstream MCP server error: session not found"],
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg-preserve-sess"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // 1. Synchronous start failure preserves native_thread_id and does NOT retry fresh session
    await driver.startTurn({
      runId: "run_sync_fail",
      threadId: "th_sync_fail",
      nativeThreadId: "large_sess_sync_fail",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Continue",
    });
    const syncFailed = await waitForEvent(
      events,
      (e) => e.run_id === "run_sync_fail" && e.kind === "run.failed",
    );
    expect(syncFailed.native_thread_id).toBe("large_sess_sync_fail");
    expect(syncFailed.data.error_code).toBe("claude_start_failed");
    expect(invocationCount).toBe(1);

    // 2. Confirmed resumed session error preserves native_thread_id and does NOT wipe/retry fresh session
    await driver.startTurn({
      runId: "run_confirmed_fail",
      threadId: "th_confirmed_fail",
      nativeThreadId: "large_sess_confirmed",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Run MCP call",
    });
    const confirmedFailed = await waitForEvent(
      events,
      (e) => e.run_id === "run_confirmed_fail" && e.kind === "run.failed",
    );
    expect(confirmedFailed.native_thread_id).toBe("large_sess_confirmed");
    expect(String(confirmedFailed.data.error_message)).toContain("Upstream MCP server error");
    expect(invocationCount).toBe(2);
  });

  it("resets api_retry silence budget while retries keep arriving, ignores <synthetic> frames as recovery, and preserves nativeThreadId on stalled retry timeout", async () => {
    vi.useFakeTimers();
    try {
      const yieldQueue: Array<Record<string, unknown>> = [];
      let notifyYield: (() => void) | undefined;
      let interruptCount = 0;
      let closeCount = 0;

      const pushSdkFrame = (frame: Record<string, unknown>) => {
        yieldQueue.push(frame);
        notifyYield?.();
        notifyYield = undefined;
      };

      const mockQuery: ClaudeQueryFn = () => {
        async function* stream() {
          while (true) {
            if (yieldQueue.length === 0) {
              await new Promise<void>((resolve) => {
                notifyYield = resolve;
              });
              continue;
            }
            yield yieldQueue.shift()!;
          }
        }
        return makeMockQueryHandle(stream(), {
          onInterrupt: () => {
            interruptCount += 1;
          },
          onClose: () => {
            closeCount += 1;
          },
        });
      };

      driver = new ClaudeDriver({
        workspaceRoot: tmpDir,
        claudeConfigDir: path.join(tmpDir, "cfg-api-retry"),
        queryFn: mockQuery,
        apiRetryBudgetMs: 10 * 60 * 1_000,
      });
      const events: RunnerEventPayload[] = [];
      driver.setEventListener((ev) => events.push(ev));

      await driver.startTurn({
        runId: "run_api_retry",
        threadId: "th_api_retry",
        nativeThreadId: "large_sess_retrying",
        runtimeMode: "auto",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Summarize repo",
      });

      pushSdkFrame({ type: "system", subtype: "init", session_id: "large_sess_retrying" });
      await vi.advanceTimersByTimeAsync(0);

      // 12 consecutive api_retry frames spaced 1 minute apart (> 10 minutes total) must NOT fail the turn
      for (let attempt = 1; attempt <= 12; attempt++) {
        pushSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt,
          max_retries: 400,
          retry_delay_ms: 60_000,
          error_status: 503,
          error: "server_error",
          session_id: "large_sess_retrying",
        });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(events.some((e) => e.kind === "run.failed")).toBe(false);
      }

      // A <synthetic> assistant notice during retry is NOT recovery and must not clear the silence timer
      pushSdkFrame({
        type: "assistant",
        session_id: "large_sess_retrying",
        message: {
          id: "msg_synth_1",
          model: "<synthetic>",
          role: "assistant",
          content: [{ type: "text", text: "API Error: 503" }],
        },
      });
      await vi.advanceTimersByTimeAsync(8 * 60 * 1_000);
      expect(events.some((e) => e.kind === "run.failed")).toBe(false);
      expect(events.some((e) => e.kind === "text.delta")).toBe(false);

      // Reaching 10 minutes of silence after attempt 12 fails the stalled turn while preserving native_thread_id
      await vi.advanceTimersByTimeAsync(60_000);
      const failed = events.find(
        (e) => e.run_id === "run_api_retry" && e.kind === "run.failed",
      );
      expect(failed).toBeDefined();
      expect(failed!.native_thread_id).toBe("large_sess_retrying");
      expect(failed!.data.error_code).toBe("api_error_503");
      expect(String(failed!.data.error_message)).toContain("attempt 12/400");
      expect(interruptCount).toBe(1);
      expect(closeCount).toBeGreaterThanOrEqual(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("protects active turns on idle_timeout unloadThread and releases cleanly once idle", async () => {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const mockQuery: ClaudeQueryFn = () => {
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_idle_sess" };
        await turnGate;
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_idle_sess",
          result: "done",
        };
      }
      return makeMockQueryHandle(stream());
    };

    driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg-idle"),
      queryFn: mockQuery,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_c_idle",
      threadId: "th_c_idle",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Long running turn",
    });
    await waitForEvent(events, (e) => e.kind === "run.started");

    // Idle unload must NOT interrupt an active turn, and releaseIdleSession returns false while active
    expect(driver.hasActiveTurns()).toBe(true);
    await driver.unloadThread({ threadId: "th_c_idle", reason: "idle_timeout" });
    expect(await driver.releaseIdleSession()).toBe(false);
    expect(events.some((e) => e.kind === "run.interrupted")).toBe(false);

    // Finish turn -> driver is now idle and releaseIdleSession returns true
    releaseTurn();
    await waitForEvent(events, (e) => e.kind === "run.completed");
    expect(driver.hasActiveTurns()).toBe(false);
    expect(await driver.hasPendingBackgroundWork()).toBe(false);
    expect(await driver.releaseIdleSession()).toBe(true);
  });

  it("respects Claude precomputeCompactionEnabled opt-outs and suppresses immediate repeat summaries after adoption", async () => {
    const claudeConfigDir = path.join(tmpDir, "claude-config");
    const projectKey = tmpDir.replace(/[^a-zA-Z0-9]/g, "-");
    const projectDir = path.join(claudeConfigDir, "projects", projectKey);
    await fs.mkdir(projectDir, { recursive: true });
    const sourceId = "sess-claude-src";
    const copyId = "sess-claude-copy";
    const sourceTranscript = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: sourceId,
        message: { role: "user", content: "hello" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId: sourceId,
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "hi" }],
        },
      }),
    ].join("\n") + "\n";
    await fs.writeFile(path.join(projectDir, `${sourceId}.jsonl`), sourceTranscript, "utf8");

    // 1. Project .claude/settings.json opt-out prevents prepareBackgroundCompaction from forking.
    await fs.mkdir(path.join(tmpDir, ".claude"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, ".claude", "settings.json"),
      JSON.stringify({ precomputeCompactionEnabled: false }),
      "utf8",
    );

    let forkCalled = 0;
    const driverOptOut = new ClaudeDriver({
      claudeConfigDir,
      workspaceRoot: tmpDir,
      backgroundCompactionEnabled: true,
      forkSessionFn: async () => {
        forkCalled += 1;
        return { sessionId: copyId };
      },
      queryFn: () => {
        throw new Error("should not run");
      },
    });
    expect(
      await driverOptOut.prepareBackgroundCompaction({
        threadId: "th-optout",
        sourceNativeThreadId: sourceId,
        cwd: tmpDir,
      }),
    ).toBeNull();
    expect(forkCalled).toBe(0);

    // Remove settings opt-out to test query-level getSettings + applyFlagSettings & adoptedCompactions.
    await fs.rm(path.join(tmpDir, ".claude", "settings.json"), { force: true });

    let effectivePrecompute = true;
    const appliedFlags: Array<Record<string, unknown>> = [];
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const observedUsages: Array<{ usedTokens: number; retainedTokens?: number }> = [];

    const queryFn: ClaudeQueryFn = (invocation: ClaudeQueryInvocation): ClaudeQueryHandle => {
      const resumed = invocation.options?.resume;
      const isCompactionQuery = resumed === copyId && invocation.options?.permissionMode === "default";
      if (isCompactionQuery) {
        // Compaction query must pass precomputeCompactionEnabled: false.
        expect((invocation.options as Record<string, unknown>).settings).toMatchObject({
          precomputeCompactionEnabled: false,
        });
        async function* compactGen() {
          yield {
            type: "system",
            subtype: "compact_boundary",
            session_id: copyId,
            compact_metadata: { pre_tokens: 80_000, post_tokens: 20_000 },
          };
          yield { type: "result", subtype: "success", session_id: copyId, result: "compacted" };
        }
        return Object.assign(compactGen(), {
          interrupt: async () => {},
          close: () => {},
        }) as unknown as ClaudeQueryHandle;
      }
      async function* liveGen() {
        yield { type: "system", subtype: "init", session_id: resumed ?? sourceId };
        if (resumed === copyId) {
          // First step after adopting compacted copy reports 70k (already > 65% of 100k).
          yield {
            type: "assistant",
            session_id: copyId,
            message: {
              role: "assistant",
              content: [{ type: "text", text: "step 1" }],
              usage: { input_tokens: 70_000, output_tokens: 500 },
            },
          };
          // Second step grows to 90k -> 90k - 70k = 20k >= 0.65 * (100k - 70k) = 19.5k.
          yield {
            type: "assistant",
            session_id: copyId,
            message: {
              role: "assistant",
              content: [{ type: "text", text: "step 2" }],
              usage: { input_tokens: 90_000, output_tokens: 500 },
            },
          };
        } else {
          await turnGate;
        }
        yield { type: "result", subtype: "success", session_id: resumed ?? sourceId, result: "ok" };
      }
      return Object.assign(liveGen(), {
        interrupt: async () => {},
        close: () => {},
        getContextUsage: async () => ({ autoCompactThreshold: 100_000 }),
        getSettings: async () => ({
          effective: { precomputeCompactionEnabled: effectivePrecompute },
        }),
        applyFlagSettings: async (settings: Record<string, unknown>) => {
          appliedFlags.push(settings);
          if (typeof settings.precomputeCompactionEnabled === "boolean") {
            effectivePrecompute = settings.precomputeCompactionEnabled;
          }
        },
      }) as unknown as ClaudeQueryHandle;
    };

    const events: RunnerEventPayload[] = [];
    const driver = new ClaudeDriver({
      claudeConfigDir,
      workspaceRoot: tmpDir,
      backgroundCompactionEnabled: true,
      queryFn,
      forkSessionFn: async () => {
        // Write valid compacted copy transcript for applyPreparedCompaction later.
        const copyTranscript = [
          JSON.stringify({ type: "custom-title", customTitle: "Bettermost (background compaction)", sessionId: copyId }),
          JSON.stringify({
            type: "user",
            uuid: "f-u1",
            parentUuid: null,
            sessionId: copyId,
            forkedFrom: { sessionId: sourceId, messageUuid: "u1" },
            message: { role: "user", content: "hello" },
          }),
          JSON.stringify({
            type: "assistant",
            uuid: "f-a1",
            parentUuid: "f-u1",
            sessionId: copyId,
            forkedFrom: { sessionId: sourceId, messageUuid: "a1" },
            message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "hi" }] },
          }),
          JSON.stringify({
            type: "system",
            subtype: "compact_boundary",
            uuid: "cb1",
            parentUuid: null,
            logicalParentUuid: "f-a1",
            sessionId: copyId,
          }),
          JSON.stringify({
            type: "user",
            uuid: "sum1",
            parentUuid: "cb1",
            sessionId: copyId,
            isCompactSummary: true,
            message: { role: "user", content: "Summary" },
          }),
        ].join("\n") + "\n";
        await fs.writeFile(path.join(projectDir, `${copyId}.jsonl`), copyTranscript, "utf8");
        return { sessionId: copyId };
      },
    });
    driver.setEventListener((e) => events.push(e));
    driver.setCompactionObserver({
      onTokenUsage: (e) =>
        observedUsages.push({
          usedTokens: e.usage.usedTokens,
          ...(e.retainedTokens !== undefined ? { retainedTokens: e.retainedTokens } : {}),
        }),
      onNativeCompaction: () => {},
    });

    await driver.startTurn({
      runId: "run-claim",
      threadId: "th-claim",
      nativeThreadId: sourceId,
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "work",
    });
    await waitForEvent(events, (e) => e.run_id === "run-claim" && e.kind === "run.started");

    const prepared = await driver.prepareBackgroundCompaction({
      threadId: "th-claim",
      sourceNativeThreadId: sourceId,
      cwd: tmpDir,
    });
    expect(prepared?.nativeThreadId).toBe(copyId);
    expect(appliedFlags).toEqual([{ precomputeCompactionEnabled: false }]);

    releaseTurn();
    await waitForEvent(events, (e) => e.run_id === "run-claim" && e.kind === "run.completed");

    // Adopt the compacted copy -> adoptedCompactions guards against immediate re-prepare.
    const applied = await driver.applyPreparedCompaction({
      threadId: "th-claim",
      sourceNativeThreadId: sourceId,
      prepared: prepared!,
      cwd: tmpDir,
    });
    expect(applied?.nativeThreadId).toBe(copyId);
    expect(
      await driver.prepareBackgroundCompaction({
        threadId: "th-claim",
        sourceNativeThreadId: copyId,
        cwd: tmpDir,
      }),
    ).toBeNull();

    // Run a turn on the adopted copy: first usage anchors retainedTokens=70_000,
    // second usage at 90_500 clears adoptedCompactions once remaining headroom threshold is reached.
    await driver.startTurn({
      runId: "run-post-adopt",
      threadId: "th-claim",
      nativeThreadId: copyId,
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "next",
    });
    await waitForEvent(events, (e) => e.run_id === "run-post-adopt" && e.kind === "run.completed");

    expect(observedUsages.some((u) => u.retainedTokens === 70_000)).toBe(true);
    await driver.shutdown();
  });
});
