import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { ClientApp } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProcessLedger } from "../src/core/processLedger.js";
import {
  AcpTurnRuntime,
  addAcpPromptUsage,
  extractMcpToolCallIdentity,
  findDefaultModeId,
  findPlanModeId,
  mapAcpSessionUpdate,
  openAcpConnection,
  parseAcpSessionConfig,
  readAcpPromptUsage,
  selectAcpPermissionOutcome,
  type AcpEventMapperContext,
} from "../src/drivers/acp/index.js";
import type { RunnerEventPayload } from "../src/protocol/types.js";

async function waitForEvent(
  events: RunnerEventPayload[],
  predicate: (ev: RunnerEventPayload) => boolean,
  timeoutMs = 5_000,
): Promise<RunnerEventPayload> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(
    `Timed out waiting for event. Captured: ${JSON.stringify(events.map((e) => e.kind))}`,
  );
}

describe("parseAcpSessionConfig", () => {
  it("keeps every model an agent advertises, including a current model past the 256th (T3 Code #60243)", () => {
    const options = Array.from({ length: 300 }, (_, i) => ({ value: `m-${i}`, name: `Model ${i}` }));
    const parsed = parseAcpSessionConfig({
      sessionId: "s-many",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "m-299",
          options,
        },
      ],
    });
    expect(parsed.models).toHaveLength(300);
    expect(parsed.models.find((m) => m.is_default)?.id).toBe("m-299");

    const legacy = parseAcpSessionConfig({
      sessionId: "s-many-legacy",
      models: {
        currentModelId: "m-280",
        availableModels: options.map((o) => ({ modelId: o.value, name: o.name })),
      },
    });
    expect(legacy.models).toHaveLength(300);
  });

  it("parses standard configOptions including thought_level and Mistral Vibe thinking category", () => {
    const parsed = parseAcpSessionConfig({
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "vibe-pro",
          options: [
            {
              group: "default",
              name: "Default",
              options: [
                { value: "vibe-pro", name: "Vibe Pro" },
                { value: "vibe-fast", name: "Vibe Fast" },
              ],
            },
          ],
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thinking",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
        {
          id: "collab",
          name: "Mode",
          category: "collaboration_mode",
          type: "select",
          currentValue: "code",
          options: [
            { value: "code", name: "Code" },
            { value: "plan", name: "Plan" },
          ],
        },
      ],
    } as never);

    expect(parsed.modelConfigId).toBe("model");
    expect(parsed.currentModel).toBe("vibe-pro");
    expect(parsed.usesLegacyModelSet).toBe(false);
    expect(parsed.thoughtLevelConfigId).toBe("thinking");
    expect(parsed.supportedEfforts).toEqual(["low", "medium", "high"]);
    expect(parsed.currentThoughtLevel).toBe("medium");
    expect(parsed.models).toEqual([
      {
        id: "vibe-pro",
        display_name: "Vibe Pro",
        supports_reasoning: true,
        supported_efforts: ["low", "medium", "high"],
        default_effort: "medium",
        is_default: true,
      },
      {
        id: "vibe-fast",
        display_name: "Vibe Fast",
        supports_reasoning: true,
        supported_efforts: ["low", "medium", "high"],
        default_effort: "medium",
      },
    ]);
    expect(parsed.modeConfigId).toBe("collab");
    expect(findPlanModeId(parsed)).toBe("plan");
    expect(findDefaultModeId(parsed)).toBe("code");
  });

  it("parses legacy models.availableModels with per-model _meta reasoningEfforts and legacy modes", () => {
    const parsed = parseAcpSessionConfig(
      {
        sessionId: "s2",
        models: {
          currentModelId: "grok-4",
          availableModels: [
            {
              modelId: "grok-4",
              name: "Grok 4",
              _meta: {
                reasoningEfforts: [{ value: "low" }, { value: "high" }],
                reasoningEffort: "high",
              },
            },
            {
              modelId: "grok-mini",
              name: "Grok Mini",
              _meta: { supportsReasoningEffort: false },
            },
          ],
        },
        modes: {
          currentModeId: "agent",
          availableModes: [
            { id: "agent", name: "Agent" },
            { id: "architect-plan", name: "Plan Mode" },
          ],
        },
      },
      { defaultSupportsReasoning: false },
    );

    expect(parsed.usesLegacyModelSet).toBe(true);
    expect(parsed.usesLegacySessionModes).toBe(true);
    expect(parsed.models).toEqual([
      {
        id: "grok-4",
        display_name: "Grok 4",
        supports_reasoning: true,
        supported_efforts: ["low", "high"],
        default_effort: "high",
        is_default: true,
      },
      {
        id: "grok-mini",
        display_name: "Grok Mini",
        supports_reasoning: false,
      },
    ]);
    expect(findPlanModeId(parsed)).toBe("architect-plan");
    expect(findDefaultModeId(parsed)).toBe("agent");
  });
});

describe("extractMcpToolCallIdentity and mapAcpSessionUpdate", () => {
  it("recognizes MCP calls by ACP tool call name, _meta, and qualified title (bcafd50746)", () => {
    expect(
      extractMcpToolCallIdentity({
        name: "mcp_bettermost_search_posts",
        title: "Search Posts",
      }),
    ).toEqual({ server: "bettermost", tool: "search_posts" });

    expect(
      extractMcpToolCallIdentity({
        name: "mcp__github__list_issues",
        title: "List Issues",
      }),
    ).toEqual({ server: "github", tool: "list_issues" });

    expect(
      extractMcpToolCallIdentity({
        title: "Render HTML",
        meta: {
          fx: { toolCall: { mcp: { server: "bettermost", tool: "html_render" } } },
        },
      }),
    ).toEqual({ server: "bettermost", tool: "html_render" });

    const ctx: AcpEventMapperContext = {
      threadId: "th-1",
      runId: "run-1",
      nativeThreadId: "sess-1",
      toolCalls: new Map(),
    };
    const events = mapAcpSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-mcp-1",
        name: "mcp__bettermost__send_message",
        title: "Send Message",
        kind: "other",
        status: "in_progress",
        rawInput: { channel: "general" },
      } as never,
      ctx,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.data.kind).toBe("tool_call");
    expect(events[0]?.data.payload).toMatchObject({
      tool_name: "mcp__bettermost__send_message",
      mcp_server: "bettermost",
      mcp_tool: "send_message",
    });
  });
});

describe("openAcpConnection & AcpTurnRuntime", () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let stateDir: string;
  let ledger: ProcessLedger;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bettermost-acp-core-"));
    workspaceRoot = path.join(tmpDir, "workspace");
    stateDir = path.join(tmpDir, "state");
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    ledger = await ProcessLedger.create({ stateDir });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("includes redacted stderr tail when agent exits before completing ACP initialize", async () => {
    const failingScript = path.join(tmpDir, "fail-agent.mjs");
    await fs.writeFile(
      failingScript,
      [
        "#!/usr/bin/env node",
        "process.stderr.write('fatal startup error with key sk-1234567890abcdef123456\\n');",
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    await expect(
      openAcpConnection({
        executable: process.execPath,
        args: [failingScript],
        cwd: workspaceRoot,
        env: process.env,
        client: new ClientApp(),
        processLedger: ledger,
        label: "test-agent",
      }),
    ).rejects.toThrow(/test-agent exited before completing ACP initialize.*\[REDACTED\]/);
  });

  it("reopens a fresh session when agent does not advertise loadSession/resume (9c07e7f3aa) and reports skipped HTTP MCP servers (5c30b614e7)", async () => {
    const logPath = path.join(tmpDir, "acp-reopen.jsonl");
    const agentScript = path.join(tmpDir, "no-resume-agent.mjs");
    await fs.writeFile(
      agentScript,
      [
        "#!/usr/bin/env node",
        "import * as fs from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const logPath = ${JSON.stringify(logPath)};`,
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "const rl = createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  fs.appendFileSync(logPath, JSON.stringify(msg) + '\\n');",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'no-resume', version: '1.0.0' }, agentCapabilities: { loadSession: false, mcpCapabilities: { http: false } } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fresh-sess-99', models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'M1' }, { modelId: 'm2', name: 'M2' }] }, modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan' }] } } });",
        "  } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: {} });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reopened OK' } } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const runtime = new AcpTurnRuntime({
      label: "ACP",
      errorCodePrefix: "acp",
      processLedger: ledger,
      log: (level, message, meta) => {
        if (level === "warn") warnings.push({ message, ...(meta ? { meta } : {}) });
      },
    });
    const events: RunnerEventPayload[] = [];
    runtime.setEventListener((ev) => events.push(ev));

    try {
      const started = await runtime.startTurn(
        {
          runId: "run-reopen-1",
          threadId: "th-reopen-1",
          nativeThreadId: "stale-old-session-1",
          model: "m2",
          runtimeMode: "full-access",
          interactionMode: "plan",
          cwd: workspaceRoot,
          prompt: "continue work",
          mcp: {
            serverName: "bettermost",
            url: "http://127.0.0.1:43210/mcp",
            bearerToken: "bmrt_secret_token_value",
          },
        },
        async () => ({
          executable: process.execPath,
          args: [agentScript],
          cwd: workspaceRoot,
          env: process.env,
          label: "no-resume-agent",
          reopenOnUnsupportedResume: true,
        }),
      );

      expect(started.nativeThreadId).toBe("fresh-sess-99");
      await waitForEvent(events, (e) => e.kind === "run.completed");

      const startedEv = events.find((e) => e.kind === "run.started");
      expect(startedEv?.data).toMatchObject({
        session_lost: true,
        previous_native_thread_id: "stale-old-session-1",
        skipped_http_mcp_servers: ["bettermost"],
      });
      expect(warnings.some((w) => w.message.includes("bettermost"))).toBe(true);

      const recorded = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
      expect(recorded.some((m) => m.method === "session/load")).toBe(false);
      expect(recorded.some((m) => m.method === "session/new")).toBe(true);
      expect(
        recorded.some(
          (m) => m.method === "session/set_model" && m.params?.modelId === "m2",
        ),
      ).toBe(true);
      expect(
        recorded.some(
          (m) => m.method === "session/set_mode" && m.params?.modeId === "plan",
        ),
      ).toBe(true);
    } finally {
      await runtime.shutdown();
    }
  });

  it("records PromptResponse.usage on the terminal event (T3 Code #61253)", async () => {
    const agentScript = path.join(tmpDir, "usage-agent.mjs");
    await fs.writeFile(
      agentScript,
      [
        "#!/usr/bin/env node",
        "import { createInterface } from 'node:readline';",
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "const rl = createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'usage-agent', version: '1.0.0' }, agentCapabilities: {} } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'usage-sess' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { totalTokens: 1530, inputTokens: 1200, outputTokens: 330, thoughtTokens: 400, cachedReadTokens: 1000 } } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    for (const geminiPromptUsage of [false, true]) {
      const runtime = new AcpTurnRuntime({
        label: "ACP",
        errorCodePrefix: "acp",
        processLedger: ledger,
        geminiPromptUsage,
      });
      const events: RunnerEventPayload[] = [];
      runtime.setEventListener((ev) => events.push(ev));
      try {
        await runtime.startTurn(
          {
            runId: `run-usage-${geminiPromptUsage}`,
            threadId: `th-usage-${geminiPromptUsage}`,
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspaceRoot,
            prompt: "hello",
          },
          async () => ({
            executable: process.execPath,
            args: [agentScript],
            cwd: workspaceRoot,
            env: process.env,
            label: "usage-agent",
          }),
        );
        const completed = await waitForEvent(events, (e) => e.kind === "run.completed");
        expect(completed.data.usage).toEqual(
          geminiPromptUsage
            ? // Antigravity leaves cache reads out of inputTokens.
              { input_tokens: 2200, output_tokens: 330, cached_input_tokens: 1000, reasoning_tokens: 330, total_tokens: 2530 }
            : { input_tokens: 1200, output_tokens: 330, cached_input_tokens: 1000, reasoning_tokens: 330, total_tokens: 1530 },
        );
      } finally {
        await runtime.shutdown();
      }
    }
  });

  it("sums usage across a steered turn's prompts and ignores malformed samples", () => {
    const first = readAcpPromptUsage({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 4 } });
    const second = readAcpPromptUsage({ usage: { inputTokens: 5, outputTokens: 1, thoughtTokens: 1 } });
    expect(readAcpPromptUsage({ usage: { inputTokens: "x", outputTokens: 1 } })).toBeUndefined();
    expect(readAcpPromptUsage({ stopReason: "end_turn" })).toBeUndefined();
    expect(addAcpPromptUsage(first, second)).toEqual({
      inputTokens: 15,
      outputTokens: 3,
      thoughtTokens: 1,
      cachedReadTokens: 4,
    });
    expect(addAcpPromptUsage(first, undefined)).toBe(first);
  });

  it("uses session/resume when agent advertises sessionCapabilities.resume without loadSession, and reopens on -32601", async () => {
    const logPath = path.join(tmpDir, "acp-resume-fallback.jsonl");
    const agentScript = path.join(tmpDir, "resume-32601-agent.mjs");
    await fs.writeFile(
      agentScript,
      [
        "#!/usr/bin/env node",
        "import * as fs from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const logPath = ${JSON.stringify(logPath)};`,
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "const rl = createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  fs.appendFileSync(logPath, JSON.stringify(msg) + '\\n');",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'resume-agent', version: '1.0.0' }, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } } });",
        "  } else if (msg.method === 'session/resume') {",
        "    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'reopened-sess-2' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const runtime = new AcpTurnRuntime({
      label: "ACP",
      errorCodePrefix: "acp",
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    runtime.setEventListener((ev) => events.push(ev));

    try {
      const started = await runtime.startTurn(
        {
          runId: "run-resume-1",
          threadId: "th-resume-1",
          nativeThreadId: "old-resume-sess",
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspaceRoot,
          prompt: "hello",
        },
        async () => ({
          executable: process.execPath,
          args: [agentScript],
          cwd: workspaceRoot,
          env: process.env,
          label: "resume-agent",
          reopenOnUnsupportedResume: true,
        }),
      );
      expect(started.nativeThreadId).toBe("reopened-sess-2");
      await waitForEvent(events, (e) => e.kind === "run.completed");

      const startedEv = events.find((e) => e.kind === "run.started");
      expect(startedEv?.data).toMatchObject({
        session_lost: true,
        previous_native_thread_id: "old-resume-sess",
      });

      const recorded = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method?: string });
      expect(recorded.some((m) => m.method === "session/resume")).toBe(true);
      expect(recorded.some((m) => m.method === "session/new")).toBe(true);
    } finally {
      await runtime.shutdown();
    }
  });

  it("preserves U+2028/U+2029 inside JSON stdout frames and redacts stderr before truncating", async () => {
    const secret = "sk-super-secret-value-9876543210";
    const agentScript = path.join(tmpDir, "unicode-stderr-agent.mjs");
    await fs.writeFile(
      agentScript,
      [
        "import { createInterface } from 'node:readline';",
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        `    process.stderr.write('x'.repeat(20) + ' ' + ${JSON.stringify(secret)} + ' ' + 'y'.repeat(4090) + '\\n');`,
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'unicode', version: '1.0.0' } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'u-1' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    // Emit literal U+2028 and U+2029 inside JSON string payload (not escaped).",
        "    const frame = '{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"u-1\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"hello\\u2028world\\u2029!\"}}}}';",
        "    process.stdout.write(frame + '\\n');",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    let seenText = "";
    const client = new ClientApp().onNotification("session/update", ({ params }) => {
      if (
        params.update.sessionUpdate === "agent_message_chunk" &&
        params.update.content.type === "text"
      ) {
        seenText += params.update.content.text;
      }
    });

    const handle = await openAcpConnection({
      executable: process.execPath,
      args: [agentScript],
      cwd: workspaceRoot,
      env: process.env,
      client,
      knownSecrets: [secret],
      label: "unicode-agent",
    });

    try {
      const sess = await handle.connection.agent.request("session/new", {
        cwd: workspaceRoot,
        mcpServers: [],
      });
      await handle.connection.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "hi" }],
      });
      expect(seenText).toBe("hello\u2028world\u2029!");
      const tail = handle.getStderrTail();
      expect(tail).not.toContain(secret);
      expect(tail).not.toContain("secret-value");
    } finally {
      await handle.close();
    }
  });

  it("never escalates one-time accept to allow_always and preserves byte-for-byte option IDs", () => {
    const onlyAlways = [{ optionId: "always_1", name: "Always", kind: "allow_always" as const }];
    expect(selectAcpPermissionOutcome(onlyAlways, "accept")).toEqual({ outcome: "cancelled" });
    expect(selectAcpPermissionOutcome(onlyAlways, "acceptForSession")).toEqual({
      outcome: "selected",
      optionId: "always_1",
    });

    const parsed = parseAcpSessionConfig({
      sessionId: "s-ids",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "model-a ",
          options: [
            { value: "model-a", name: " Model A " },
            { value: "model-a ", name: "Model A Padded" },
          ],
        },
        {
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: " high ",
          options: [{ value: " high ", name: "High" }],
        },
      ],
    });
    expect(parsed.models.map((m) => m.id)).toEqual(["model-a", "model-a "]);
    expect(parsed.models[0]?.display_name).toBe("Model A");
    expect(parsed.supportedEfforts).toEqual([" high "]);
  });

  it("redacts secrets from command cwd, tool locations, and markdown plan paths", () => {
    const secret = "tok_path_secret_1234";
    const ctx: AcpEventMapperContext = {
      threadId: "th-redact",
      runId: "run-redact",
      nativeThreadId: "sess-redact",
      knownSecrets: [secret],
      toolCalls: new Map(),
    };
    const cmdEvs = mapAcpSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "run",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "ls", cwd: `/tmp/${secret}/repo` },
      },
      ctx,
    );
    expect(JSON.stringify(cmdEvs)).not.toContain(secret);

    const locEvs = mapAcpSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "read",
        kind: "read",
        status: "completed",
        locations: [{ path: `/tmp/${secret}/file.ts`, line: 10 }],
      },
      ctx,
    );
    expect(JSON.stringify(locEvs)).not.toContain(secret);

    const planEvs = mapAcpSessionUpdate(
      {
        sessionUpdate: "plan_update",
        plan: {
          type: "markdown",
          planId: "p1",
          content: "plan body",
          path: `/tmp/${secret}/plan.md`,
        },
      } as unknown as Parameters<typeof mapAcpSessionUpdate>[0],
      ctx,
    );
    expect(JSON.stringify(planEvs)).not.toContain(secret);
  });

  it("scopes explicit unloadThread to requested threadId and leaves Plan mode for id=planner/name=Plan", async () => {
    const logPath = path.join(tmpDir, "mode-unload.jsonl");
    const agentScript = path.join(tmpDir, "mode-unload-agent.mjs");
    await fs.writeFile(
      agentScript,
      [
        "import * as fs from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const logPath = ${JSON.stringify(logPath)};`,
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "let promptId = null;",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  fs.appendFileSync(logPath, JSON.stringify(msg) + '\\n');",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'planner', version: '1.0.0' }, agentCapabilities: { loadSession: true } } });",
        "  } else if (msg.method === 'session/load' || msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'shared-native-1', modes: { currentModeId: 'planner', availableModes: [{ id: 'planner', name: 'Plan' }, { id: 'code', name: 'Code' }] } } });",
        "  } else if (msg.method === 'session/set_mode') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: {} });",
        "  } else if (msg.method === 'session/prompt') {",
        "    promptId = msg.id;",
        "    if (process.env.HOLD_PROMPT !== '1') send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  } else if (msg.method === 'session/cancel' && promptId !== null) {",
        "    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const runtime = new AcpTurnRuntime({
      label: "ACP",
      errorCodePrefix: "acp",
      processLedger: ledger,
      interruptGraceMs: 200,
    });
    const events: RunnerEventPayload[] = [];
    runtime.setEventListener((ev) => events.push(ev));

    try {
      // Verify leaving Plan mode when mode ID is "planner" (display name "Plan")
      await runtime.startTurn(
        {
          runId: "run-leave-plan",
          threadId: "th-leave-plan",
          nativeThreadId: "shared-native-1",
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspaceRoot,
          prompt: "back to code",
        },
        async () => ({
          executable: process.execPath,
          args: [agentScript],
          cwd: workspaceRoot,
          env: process.env,
          label: "planner-agent",
        }),
      );
      await waitForEvent(events, (e) => e.run_id === "run-leave-plan" && e.kind === "run.completed");
      const msgs = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method?: string; params?: { modeId?: string } });
      expect(msgs.some((m) => m.method === "session/set_mode" && m.params?.modeId === "code")).toBe(
        true,
      );

      // Verify unloading thread A does NOT interrupt thread B sharing native session ID "shared-native-1"
      await runtime.startTurn(
        {
          runId: "run-a",
          threadId: "th-a",
          instanceKey: "agent-a",
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspaceRoot,
          prompt: "hold a",
        },
        async () => ({
          executable: process.execPath,
          args: [agentScript],
          cwd: workspaceRoot,
          env: { ...process.env, HOLD_PROMPT: "1" },
          label: "agent-a",
        }),
      );
      await runtime.startTurn(
        {
          runId: "run-b",
          threadId: "th-b",
          instanceKey: "agent-b",
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspaceRoot,
          prompt: "hold b",
        },
        async () => ({
          executable: process.execPath,
          args: [agentScript],
          cwd: workspaceRoot,
          env: { ...process.env, HOLD_PROMPT: "1" },
          label: "agent-b",
        }),
      );
      await waitForEvent(events, (e) => e.run_id === "run-a" && e.kind === "run.started");
      await waitForEvent(events, (e) => e.run_id === "run-b" && e.kind === "run.started");

      await runtime.unloadThread({
        threadId: "th-a",
        instanceKey: "agent-a",
        nativeThreadId: "shared-native-1",
        reason: "explicit",
      });
      await waitForEvent(events, (e) => e.run_id === "run-a" && e.kind === "run.interrupted");
      expect(events.some((e) => e.run_id === "run-b" && e.kind === "run.interrupted")).toBe(false);
    } finally {
      await runtime.shutdown();
    }
  });
});
