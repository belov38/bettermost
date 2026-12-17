import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProcessLedger } from "../src/core/processLedger.js";
import { SessionManager } from "../src/core/sessionManager.js";
import { mapAcpSessionUpdate } from "../src/drivers/acp/eventMapper.js";
import {
  AcpRegistryDriver,
  AcpRegistryProbeCache,
  acpRegistryProbeTtlMs,
  buildAcpRegistryChildEnv,
  buildRegistryLaunchIdentity,
  normalizeRegistryCommandPath,
  parseAcpAgentsConfig,
  parseAcpRegistryManifest,
  prefersHttpMcpTransport,
  resolveAcpRegistryDistribution,
  resolveAcpRegistryPlatformTarget,
  validateLocalExecutable,
  type AcpRegistryAgent,
} from "../src/drivers/acpRegistry/index.js";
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

describe("ACP Registry manifest & musl platform selection (b60cbfc74d)", () => {
  const sampleAgent: AcpRegistryAgent = {
    id: "kimi-cli",
    name: "Kimi Code",
    version: "2.6.1",
    description: "Kimi ACP agent",
    distribution: {
      binary: {
        "linux-x86_64": {
          archive: "https://example.com/kimi-linux-x86_64.tar.gz",
          cmd: "bin/kimi",
          args: ["acp"],
          env: { KIMI_MODE: "acp" },
        },
        "linux-x86_64-musl": {
          archive: "https://example.com/kimi-linux-x86_64-musl.tar.gz",
          cmd: "bin/kimi-musl",
          args: ["acp"],
        },
        "windows-x86_64": {
          archive: "https://example.com/kimi-win-x64.zip",
          cmd: "kimi.exe",
        },
      },
      npx: {
        package: "@moonshot/kimi-acp@2.6.1",
        args: ["acp"],
      },
    },
  };

  it("selects musl binary target on musl Linux hosts and never falls back to glibc without commandOverride", () => {
    const muslTarget = resolveAcpRegistryPlatformTarget("linux", "x64", "musl");
    expect(muslTarget).toBe("linux-x86_64-musl");

    const muslDist = resolveAcpRegistryDistribution({
      agent: sampleAgent,
      preference: "binary",
      platformTarget: muslTarget,
    });
    expect(muslDist?.kind).toBe("binary");
    expect(muslDist?.binaryPlatformKey).toBe("linux-x86_64-musl");
    expect(muslDist?.binaryTarget?.cmd).toBe("bin/kimi-musl");

    // When no -musl build exists, musl host must NOT silently select glibc binary.
    const glibcOnlyAgent: AcpRegistryAgent = {
      ...sampleAgent,
      distribution: {
        binary: {
          "linux-x86_64": sampleAgent.distribution.binary!["linux-x86_64"]!,
        },
      },
    };
    expect(
      resolveAcpRegistryDistribution({
        agent: glibcOnlyAgent,
        preference: "binary",
        platformTarget: "linux-x86_64-musl",
      }),
    ).toBeUndefined();

    // With commandOverride, glibc binary entry metadata (args/env) may be reused.
    const overrideDist = resolveAcpRegistryDistribution({
      agent: glibcOnlyAgent,
      preference: "binary",
      platformTarget: "linux-x86_64-musl",
      commandOverride: true,
    });
    expect(overrideDist?.args).toEqual(["acp"]);
    expect(overrideDist?.env).toEqual({ KIMI_MODE: "acp" });

    // Windows ARM64 falls back to Windows x86_64.
    const winArmDist = resolveAcpRegistryDistribution({
      agent: sampleAgent,
      preference: "binary",
      platformTarget: resolveAcpRegistryPlatformTarget("win32", "arm64", undefined),
    });
    expect(winArmDist?.binaryPlatformKey).toBe("windows-x86_64");
  });

  it("validates manifest strictly and rejects path traversal, non-HTTPS URLs, and unpinned npx/uvx specs", () => {
    expect(normalizeRegistryCommandPath("../evil")).toBeUndefined();
    expect(normalizeRegistryCommandPath("/usr/bin/evil")).toBeUndefined();
    expect(normalizeRegistryCommandPath("C:\\evil.exe")).toBeUndefined();
    expect(normalizeRegistryCommandPath("./bin/agent")).toEqual(["bin", "agent"]);

    const parsed = parseAcpRegistryManifest({
      version: "1.0.0",
      agents: [
        sampleAgent,
        {
          id: "bad-http-agent",
          name: "Bad HTTP",
          version: "1.0.0",
          description: "Rejected because non-HTTPS",
          distribution: {
            binary: {
              "linux-x86_64": {
                archive: "http://insecure.example.com/a.tar.gz",
                cmd: "agent",
              },
            },
          },
        },
        {
          id: "bad-unpinned-npx",
          name: "Unpinned",
          version: "1.0.0",
          description: "Rejected because latest tag",
          distribution: {
            npx: { package: "@org/agent@latest" },
          },
        },
        {
          id: "bad-traversal-cmd",
          name: "Traversal",
          version: "1.0.0",
          description: "Rejected because .. in cmd",
          distribution: {
            binary: {
              "linux-x86_64": {
                archive: "https://example.com/a.tar.gz",
                cmd: "../../bin/sh",
              },
            },
          },
        },
      ],
    });
    expect(parsed.agents.map((a) => a.id)).toEqual(["kimi-cli"]);
  });
});

describe("ACP Registry config security & provisional probe backoff (1dde99c27c)", () => {
  it("enforces executable, env, and blocked dynamic linker restrictions", () => {
    expect(() => validateLocalExecutable("copilot; rm -rf /")).toThrow(/metacharacters/);
    expect(() => validateLocalExecutable("./relative/bin")).toThrow(/absolute path/);
    expect(() => validateLocalExecutable("agent.cmd", "win32")).toThrow(/Windows shell wrapper/);
    expect(validateLocalExecutable("/usr/local/bin/copilot")).toBe("/usr/local/bin/copilot");
    expect(validateLocalExecutable("copilot")).toBe("copilot");

    expect(() =>
      parseAcpAgentsConfig([
        {
          id: "bad-env",
          source: "local",
          command: "/usr/bin/env",
          env: { LD_PRELOAD: "/tmp/pwn.so" },
        },
      ]),
    ).toThrow(/blocked environment variable/);

    expect(() =>
      parseAcpAgentsConfig([
        {
          id: "bad-allowed-env",
          source: "local",
          command: "/usr/bin/env",
          allowedEnv: ["BETTERMOST_RUNNER_TOKEN"],
        },
      ]),
    ).toThrow(/blocked variable/);

    const { env, knownSecrets } = buildAcpRegistryChildEnv({
      sourceEnv: {
        PATH: "/usr/bin",
        BETTERMOST_RUNNER_TOKEN: "bmr_top_secret_runner_token",
        GITHUB_TOKEN: "ghp_1234567890abcdef123456",
        UNRELATED_SECRET: "should_not_pass",
      },
      allowedEnv: ["GITHUB_TOKEN"],
      agentEnv: { CUSTOM_API_KEY: "custom_secret_value_123" },
    });
    expect(env.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(env.UNRELATED_SECRET).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBe("ghp_1234567890abcdef123456");
    expect(env.CUSTOM_API_KEY).toBe("custom_secret_value_123");
    expect(knownSecrets).toContain("ghp_1234567890abcdef123456");
    expect(knownSecrets).toContain("custom_secret_value_123");
  });

  it("backs off provisional probe TTL exponentially for <=1 model and caps at 5 minutes", () => {
    const oneModel = [{ id: "default", display_name: "Default" }];
    const twoModels = [
      { id: "m1", display_name: "Model 1" },
      { id: "m2", display_name: "Model 2" },
    ];
    expect(acpRegistryProbeTtlMs(oneModel, 1)).toBe(30_000);
    expect(acpRegistryProbeTtlMs(oneModel, 2)).toBe(60_000);
    expect(acpRegistryProbeTtlMs(oneModel, 3)).toBe(120_000);
    expect(acpRegistryProbeTtlMs(oneModel, 4)).toBe(240_000);
    expect(acpRegistryProbeTtlMs(oneModel, 5)).toBe(300_000);
    expect(acpRegistryProbeTtlMs(oneModel, 10)).toBe(300_000);
    expect(acpRegistryProbeTtlMs(twoModels, 5)).toBe(15 * 60_000);

    const cache = new AcpRegistryProbeCache();
    const snap = {
      driverKind: "acp" as const,
      instanceKey: "test",
      displayName: "Test",
      enabled: true,
      status: "ready" as const,
      version: "1.0.0",
      authStatus: "authenticated" as const,
      capabilities: {
        supportsMultipleProviderThreadsPerSession: true,
        supportsSteer: true,
        supportsInterrupt: true,
        supportsPlanMode: false,
        supportsApprovals: true,
        supportsUserInput: false,
        supportsReasoning: true,
        supportsResume: true,
        supportsAttachments: false,
        runtimeModes: ["full-access" as const],
        interactionModes: ["default" as const],
      },
      models: oneModel,
      updatedAt: 1_000,
    };
    const e1 = cache.recordSuccess({
      agentId: "test",
      launchIdentity: "id-v1",
      snapshot: snap,
      now: 1_000,
    });
    expect(e1?.provisionalProbes).toBe(1);
    expect(e1?.expiresAt).toBe(31_000);
    expect(cache.get("test", "id-v1", 20_000)).toBeDefined();
    expect(cache.get("test", "id-v1", 31_000)).toBeUndefined();

    // Second consecutive provisional probe doubles the TTL to 60s.
    const e2 = cache.recordSuccess({
      agentId: "test",
      launchIdentity: "id-v1",
      snapshot: snap,
      now: 31_000,
    });
    expect(e2?.provisionalProbes).toBe(2);
    expect(e2?.expiresAt).toBe(91_000);

    // Version change resets the provisional backoff streak.
    const e3 = cache.recordSuccess({
      agentId: "test",
      launchIdentity: "id-v1",
      snapshot: { ...snap, version: "2.0.0" },
      now: 91_000,
    });
    expect(e3?.provisionalProbes).toBe(1);
    expect(e3?.expiresAt).toBe(121_000);
  });

  it("recognizes Command Code HTTP MCP transport preference", () => {
    expect(prefersHttpMcpTransport("/usr/local/bin/cmdc", [])).toBe(true);
    expect(prefersHttpMcpTransport("node", ["/opt/node_modules/command-code/dist/cli.mjs"])).toBe(
      true,
    );
    expect(prefersHttpMcpTransport("/usr/local/bin/copilot", ["--acp"])).toBe(false);
  });
});

describe("AcpRegistryDriver end-to-end", () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let stateDir: string;
  let ledger: ProcessLedger;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bettermost-acp-reg-"));
    workspaceRoot = path.join(tmpDir, "workspace");
    stateDir = path.join(tmpDir, "state");
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    ledger = await ProcessLedger.create({ stateDir });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("returns empty inventory when no ACP Registry agents are configured", async () => {
    const driver = new AcpRegistryDriver({
      stateDir,
      workspaceRoot,
      processLedger: ledger,
    });
    expect(await driver.probeAll()).toEqual([]);
    await driver.shutdown();
  });

  it("probes multiple configured ACP agents, caches probes, routes turns by instanceKey, and applies Devin quirks", async () => {
    const copilotCounter = path.join(tmpDir, "copilot-probes.txt");
    const copilotBin = path.join(tmpDir, "fake-copilot.mjs");
    await fs.writeFile(
      copilotBin,
      [
        `#!${process.execPath}`,
        "import * as fs from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const counterPath = ${JSON.stringify(copilotCounter)};`,
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "const rl = createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    fs.appendFileSync(counterPath, 'init\\n');",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Copilot ACP', version: '1.2.0' }, agentCapabilities: { loadSession: true } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cop-sess-1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'claude-sonnet', name: 'Claude Sonnet' }] }] } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from Copilot' } } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const devinLog = path.join(tmpDir, "devin-perm.jsonl");
    const devinBin = path.join(tmpDir, "fake-devin.mjs");
    await fs.writeFile(
      devinBin,
      [
        `#!${process.execPath}`,
        "import * as fs from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const permLog = ${JSON.stringify(devinLog)};`,
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "const rl = createInterface({ input: process.stdin });",
        "let pendingPromptId;",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Devin ACP', version: '2.0.0' }, agentCapabilities: { loadSession: false } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'devin-sess-1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'devin-1', options: [{ value: 'devin-1', name: 'Devin 1' }] }], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] } } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    pendingPromptId = msg.id;",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'devin-sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-devin-1', title: 'Tool', kind: 'other', status: 'in_progress', _meta: { 'cognition.ai/inferenceToolName': 'search_repo' } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'devin-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Devin reply' }, _meta: { 'cognition.ai/streamingMessageId': 'msg-devin-42' } } } });",
        "    send({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { sessionId: 'devin-sess-1', toolCall: { toolCallId: 'tc-plan', title: 'Exit plan', kind: 'other' }, options: [{ optionId: 'plan_bypass', name: 'Bypass', kind: 'allow_once' }, { optionId: 'allow_regular', name: 'Allow', kind: 'allow_once' }] } });",
        "  } else if (msg.id === 99 && msg.result) {",
        "    fs.appendFileSync(permLog, JSON.stringify(msg.result) + '\\n');",
        "    send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    let fakeNow = 10_000;
    const driver = new AcpRegistryDriver({
      stateDir,
      workspaceRoot,
      processLedger: ledger,
      now: () => fakeNow,
      agents: [
        {
          id: "github-copilot-cli",
          displayName: "GitHub Copilot",
          source: "local",
          command: copilotBin,
          args: [],
          env: {},
          allowedEnv: [],
          enabled: true,
        },
        {
          id: "devin-cli",
          displayName: "Devin",
          source: "local",
          command: devinBin,
          args: [],
          env: {},
          allowedEnv: [],
          enabled: true,
        },
      ],
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    try {
      const snaps = await driver.probeAll();
      expect(snaps).toHaveLength(2);
      const copilotSnap = snaps.find((s) => s.instanceKey === "github-copilot-cli")!;
      const devinSnap = snaps.find((s) => s.instanceKey === "devin-cli")!;
      expect(copilotSnap.status).toBe("ready");
      expect(copilotSnap.authStatus).toBe("authenticated");
      expect(copilotSnap.models).toHaveLength(2);
      expect(copilotSnap.capabilities.supportsPlanMode).toBe(false);

      expect(devinSnap.status).toBe("ready");
      expect(devinSnap.capabilities.supportsPlanMode).toBe(true);
      expect(devinSnap.capabilities.interactionModes).toEqual(["default", "plan"]);

      // Second probe within TTL hits cache for both (copilot init count stays 1).
      fakeNow += 5_000;
      await driver.probeAll();
      const probeCount = (await fs.readFile(copilotCounter, "utf8")).trim().split("\n").length;
      expect(probeCount).toBe(1);

      // Route turn to Devin by instanceKey and verify Devin quirks (title, messageId, plan_bypass filtered).
      await driver.startTurn({
        runId: "run-devin-1",
        threadId: "th-devin-1",
        instanceKey: "devin-cli",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspaceRoot,
        prompt: "inspect repo",
      });
      await waitForEvent(events, (e) => e.kind === "run.completed" && e.run_id === "run-devin-1");

      const toolEv = events.find((e) => e.kind === "item.upsert" && e.run_id === "run-devin-1");
      expect(toolEv?.data.title).toBe("search_repo");

      const textEv = events.find((e) => e.kind === "text.delta" && e.run_id === "run-devin-1");
      expect(textEv?.data.native_item_id).toBe("msg-devin-42");

      const permChoice = JSON.parse((await fs.readFile(devinLog, "utf8")).trim()) as {
        outcome: { outcome: string; optionId?: string };
      };
      expect(permChoice.outcome).toEqual({ outcome: "selected", optionId: "allow_regular" });

      // SessionManager integration: flattens multi-instance ACP snapshots and forwards instance_key.
      const emitted: RunnerEventPayload[] = [];
      const sm = new SessionManager({
        environmentId: "env-1",
        workspaceRoot,
        stateDir,
        deltaFlushMs: 10,
        drivers: [driver],
        sink: {
          sendRunEvent: (ev) => emitted.push(ev),
          sendRunlessEvent: (ev) => emitted.push(ev),
        },
      });
      const inventory = await sm.probeProviders();
      expect(inventory.map((p) => `${p.driver_kind}:${p.instance_key}`)).toEqual([
        "acp:github-copilot-cli",
        "acp:devin-cli",
      ]);

      await sm.handleServerFrame({
        id: "msg-1",
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: "run-cop-sm-1",
          thread_id: "th-cop-sm-1",
          driver_kind: "acp",
          instance_key: "github-copilot-cli",
          runtime_mode: "full-access",
          interaction_mode: "default",
          prompt: "hi copilot",
        },
      });
      await waitForEvent(emitted, (e) => e.kind === "run.completed" && e.run_id === "run-cop-sm-1");
      const copText = emitted
        .filter((e) => e.kind === "text.delta" && e.run_id === "run-cop-sm-1")
        .map((e) => String(e.data.delta))
        .join("");
      expect(copText).toBe("Hello from Copilot");
      await sm.shutdown();
    } finally {
      await driver.shutdown();
    }
  });

  it("blocks npx/uvx registry distributions unless explicitly opted in and resolves pre-installed managed binaries safely", async () => {
    const manifestPath = path.join(tmpDir, "registry.json");
    const toolsDir = path.join(stateDir, "tools");
    const platformKey = resolveAcpRegistryPlatformTarget(
      process.platform,
      process.arch,
      process.platform === "linux" ? "gnu" : undefined,
    )!;

    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        version: "1.0.0",
        agents: [
          {
            id: "pkg-only-agent",
            name: "Pkg Only",
            version: "1.0.0",
            description: "npx agent",
            distribution: {
              npx: { package: "@example/acp-agent@1.0.0" },
            },
          },
          {
            id: "managed-bin-agent",
            name: "Managed Bin",
            version: "1.2.3",
            description: "binary agent",
            distribution: {
              binary: {
                [platformKey]: {
                  archive: "https://example.com/managed.tar.gz",
                  cmd: "bin/managed-acp",
                },
              },
            },
          },
        ],
      }),
    );

    const managedBinPath = path.join(
      toolsDir,
      "managed-bin-agent",
      "1.2.3",
      platformKey,
      "bin",
      "managed-acp",
    );
    await fs.mkdir(path.dirname(managedBinPath), { recursive: true });
    await fs.writeFile(
      managedBinPath,
      [
        `#!${process.execPath}`,
        "import { createInterface } from 'node:readline';",
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "const rl = createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Managed', version: '1.2.3' } } });",
        "  else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'm-1' } });",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const driver = new AcpRegistryDriver({
      stateDir,
      toolsDir,
      workspaceRoot,
      processLedger: ledger,
      registryManifestPath: manifestPath,
      allowPackageRunners: false,
      ...(process.platform === "linux" ? { linuxLibc: "gnu" as const } : {}),
      agents: [
        {
          id: "pkg-only-agent",
          displayName: "Pkg Only",
          source: "registry",
          registryAgentId: "pkg-only-agent",
          args: [],
          env: {},
          allowedEnv: [],
          enabled: true,
        },
        {
          id: "managed-bin-agent",
          displayName: "Managed Bin",
          source: "registry",
          registryAgentId: "managed-bin-agent",
          args: [],
          env: {},
          allowedEnv: [],
          enabled: true,
        },
      ],
    });

    try {
      const snaps = await driver.probeAll();
      const pkgSnap = snaps.find((s) => s.instanceKey === "pkg-only-agent")!;
      const binSnap = snaps.find((s) => s.instanceKey === "managed-bin-agent")!;
      expect(pkgSnap.status).toBe("unavailable");
      expect(pkgSnap.error).toMatch(/BM_ACP_ALLOW_PACKAGE_RUNNERS/);
      expect(binSnap.status).toBe("ready");
      expect(binSnap.version).toBe("1.2.3");
      expect(binSnap.authStatus).toBe("authenticated");
    } finally {
      await driver.shutdown();
    }
  });

  it("rejects invalid launch-control config fields, keys probe cache on effective env, and guards stale probes", async () => {
    expect(() =>
      parseAcpAgentsConfig([
        { id: "bad-enabled", source: "local", command: "/bin/echo", enabled: "false" },
      ]),
    ).toThrow(/enabled must be a boolean/i);
    expect(() =>
      parseAcpAgentsConfig([
        { id: "bad-source", source: "remote", command: "/bin/echo" },
      ]),
    ).toThrow(/source must be "local" or "registry"/i);

    // Probe cache rejects stale recordSuccess after invalidation
    const cache = new AcpRegistryProbeCache();
    const gen0 = cache.getGeneration("agent-a");
    cache.invalidate("agent-a");
    const staleWritten = cache.recordSuccess({
      agentId: "agent-a",
      launchIdentity: "id-1",
      snapshot: {
        driverKind: "acp",
        instanceKey: "agent-a",
        displayName: "Agent A",
        enabled: true,
        status: "ready",
        authStatus: "authenticated",
        capabilities: {
          supportsMultipleProviderThreadsPerSession: true,
          supportsSteer: true,
          supportsInterrupt: true,
          supportsPlanMode: false,
          supportsApprovals: true,
          supportsUserInput: false,
          supportsReasoning: false,
          supportsResume: false,
          supportsAttachments: false,
          runtimeModes: ["full-access"],
          interactionModes: ["default"],
        },
        models: [],
        updatedAt: 1000,
      },
      now: 1000,
      expectedGeneration: gen0,
    });
    expect(staleWritten).toBeUndefined();
    expect(cache.get("agent-a", "id-1", 1000)).toBeUndefined();

    // Launch identity changes when effective child env changes (and does not leak secret plaintext)
    const idWithSecret = buildRegistryLaunchIdentity({
      distributionKind: "local",
      command: "/bin/echo",
      args: ["--acp"],
      env: { API_TOKEN: "secret-abc-123" },
    });
    const idWithoutSecret = buildRegistryLaunchIdentity({
      distributionKind: "local",
      command: "/bin/echo",
      args: ["--acp"],
      env: {},
    });
    expect(idWithSecret).not.toBe(idWithoutSecret);
    expect(idWithSecret).not.toContain("secret-abc-123");
  });

  it("forwards staged PNG images when registry agent advertises promptCapabilities.image", async () => {
    const promptLog = path.join(tmpDir, "image-prompts.jsonl");
    const agentBin = path.join(tmpDir, "image-agent");
    await fs.writeFile(
      agentBin,
      [
        `#!${process.execPath}`,
        "import * as fs from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const logPath = ${JSON.stringify(promptLog)};`,
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'ImgAgent', version: '1.0.0' }, agentCapabilities: { promptCapabilities: { image: true } } } });",
        "  } else if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'img-1' } });",
        "  } else if (msg.method === 'session/prompt') {",
        "    fs.appendFileSync(logPath, JSON.stringify(msg.params.prompt) + '\\n');",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const pngPath = path.join(tmpDir, "tiny.png");
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await fs.writeFile(pngPath, tinyPng);

    const driver = new AcpRegistryDriver({
      stateDir,
      workspaceRoot,
      processLedger: ledger,
      agents: [
        {
          id: "img-agent",
          displayName: "Image Agent",
          source: "local",
          command: agentBin,
          args: [],
          env: {},
          allowedEnv: [],
          enabled: true,
          supportsAttachments: true,
        },
      ],
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    try {
      const snaps = await driver.probeAll();
      expect(snaps[0]?.capabilities.supportsAttachments).toBe(true);

      await driver.startTurn({
        runId: "run-img-1",
        threadId: "th-img-1",
        instanceKey: "img-agent",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspaceRoot,
        prompt: "describe image",
        attachments: [{ id: "att-1", name: "tiny.png", mime_type: "image/png", path: pngPath }],
      });
      await waitForEvent(events, (e) => e.kind === "run.completed");

      const sentBlocks = JSON.parse((await fs.readFile(promptLog, "utf8")).trim()) as Array<{
        type: string;
        mimeType?: string;
        data?: string;
      }>;
      expect(sentBlocks.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(true);
    } finally {
      await driver.shutdown();
    }
  });
});

describe("buildAcpRegistryChildEnv with secret templates", () => {
  it("passes templated secrets to the child and redacts their values", () => {
    const { env, knownSecrets } = buildAcpRegistryChildEnv({
      sourceEnv: {
        PATH: "/usr/bin",
        BETTERMOST_AGENT_ENV_KEYS: "TOOL_URL,TOOL_LOGIN",
        BETTERMOST_SECRET_TEMPLATES: '[{"key":"TOOL_LOGIN","label":"Login","required":true,"sensitive":false}]',
        TOOL_URL: "http://tool.internal",
        TOOL_LOGIN: "alice-credential",
      },
    });
    expect(env.TOOL_LOGIN).toBe("alice-credential");
    expect(env.TOOL_URL).toBe("http://tool.internal");
    expect(knownSecrets).toContain("alice-credential");
    expect(knownSecrets).not.toContain("http://tool.internal");
  });

  it("redacts an agent override of a templated key", () => {
    const { env, knownSecrets } = buildAcpRegistryChildEnv({
      sourceEnv: {
        BETTERMOST_AGENT_ENV_KEYS: "TOOL_LOGIN",
        BETTERMOST_SECRET_TEMPLATES: '[{"key":"TOOL_LOGIN","label":"Login"}]',
        TOOL_LOGIN: "alice-credential",
      },
      agentEnv: { TOOL_LOGIN: "override-credential" },
    });
    expect(env.TOOL_LOGIN).toBe("override-credential");
    expect(knownSecrets).toEqual(expect.arrayContaining(["alice-credential", "override-credential"]));
  });

  it("advertises clientCapabilities.plan for ACP Registry agents and marks created ACP files as new in diff", async () => {
    const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-acpreg-plan-"));
    const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
    const capFile = path.join(localTmp, "client-caps.json");
    const fakeAgent = path.join(localTmp, "plan-agent.mjs");
    await fs.writeFile(
      fakeAgent,
      `#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    fs.writeFileSync(${JSON.stringify(capFile)}, JSON.stringify(msg.params.clientCapabilities));
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-plan" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      { mode: 0o755 },
    );

    const driver = new AcpRegistryDriver({
      stateDir: path.join(localTmp, "state"),
      workspaceRoot: localTmp,
      processLedger: localLedger,
      agents: [
        {
          id: "minimax-test",
          displayName: "MiniMax Test",
          source: "local",
          command: process.execPath,
          args: [fakeAgent],
          env: {},
          allowedEnv: [],
          enabled: true,
        },
      ],
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((e) => events.push(e));
    try {
      await driver.startTurn({
        runId: "run-plan-cap",
        threadId: "th-plan-cap",
        instanceKey: "minimax-test",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "make a plan",
      });
      await waitForEvent(events, (e) => e.run_id === "run-plan-cap" && e.kind === "run.completed");
      const caps = JSON.parse(await fs.readFile(capFile, "utf8"));
      expect(caps.plan).toEqual({});
    } finally {
      await driver.shutdown();
      await fs.rm(localTmp, { recursive: true, force: true });
    }

    // ACP file creation diff includes Git new file mode header and operation=add.
    const mapped = mapAcpSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-add",
        title: "",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "src/created.ts", oldText: null, newText: "export const x = 1;\n" }],
      },
      {
        threadId: "th-add",
        runId: "run-add",
        nativeThreadId: "sess-add",
        toolCalls: new Map(),
      },
    );
    expect(mapped).toHaveLength(1);
    expect(mapped[0]?.data.kind).toBe("file_change");
    expect(mapped[0]?.data.title).toBe("Create src/created.ts");
    expect((mapped[0]?.data.payload as Record<string, unknown>).operation).toBe("add");
    expect(String((mapped[0]?.data.payload as Record<string, unknown>).diff)).toContain(
      "new file mode 100644\n--- /dev/null\n+++ b/src/created.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;",
    );
  });
});
