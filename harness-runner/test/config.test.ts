import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { resolveBundledClaudeBinary } from "../src/drivers/claude/env.js";

describe("loadConfig", () => {
  it("loads required env vars and applies defaults", () => {
    const config = loadConfig({
      BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "secret-runner-token",
      BM_ENV_ID: "env_default_1",
    });

    expect(config.bettermostUrl).toBe("wss://chat.example.com/api/v4/harness/runner/ws");
    expect(config.runnerToken).toBe("secret-runner-token");
    expect(config.envId).toBe("env_default_1");
    expect(config.workspaceRoot).toBe("/workspace");
    expect(config.codexBinaryPath).toBe("codex");
    expect(config.codexHome).toBeUndefined();
    expect(config.codexLaunchArgs).toBe("");
    expect(config.stateDir).toBe(path.join(os.homedir(), ".bettermost-runner"));
    expect(config.deltaFlushMs).toBe(60);
    expect(config.heartbeatMs).toBe(25_000);
    expect(config.idleSessionTtlMs).toBe(120_000);
    expect(config.warmThreadTtlMs).toBe(480_000);
    expect(config.podName).toBe("");
    expect(config.nodeName).toBe("");
    expect(config.claudeBin).toBe(resolveBundledClaudeBinary() ?? "claude");
    expect(config.claudeConfigDir).toBe(path.join(os.homedir(), ".bettermost-runner", "claude"));
    expect(config.opencodeBin).toBe("opencode");
    expect(config.opencodeHome).toBe(path.join(os.homedir(), ".bettermost-runner", "opencode"));
    expect(config.opencodeServerUrl).toBeUndefined();
    expect(config.opencodeStartTimeoutMs).toBe(15_000);
    expect(config.antigravityCliChannel).toBe("pinned");
    expect(config.antigravityBin).toBeUndefined();
    expect(config.backgroundCompactionEnabled).toBe(false);
  });

  it("supports K8s StatefulSet alias env vars and prioritizes primary env vars", () => {
    const fromAliases = loadConfig({
      BETTERMOST_WSS_URL: "ws://localhost:8065/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "tok",
      BETTERMOST_ENVIRONMENT_ID: "env-alias",
      POD_NAME: "pod-alias",
      NODE_NAME: "node-alias",
      WORKSPACE_ROOT: "/srv/workspace",
    });
    expect(fromAliases.bettermostUrl).toBe("ws://localhost:8065/api/v4/harness/runner/ws");
    expect(fromAliases.envId).toBe("env-alias");
    expect(fromAliases.podName).toBe("pod-alias");
    expect(fromAliases.nodeName).toBe("node-alias");
    expect(fromAliases.workspaceRoot).toBe("/srv/workspace");

    const withPrimaryOverride = loadConfig({
      BETTERMOST_URL: "wss://primary.example/api/v4/harness/runner/ws",
      BETTERMOST_WSS_URL: "wss://alias.example/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "tok",
      BM_ENV_ID: "env-primary",
      BETTERMOST_ENVIRONMENT_ID: "env-alias",
      BM_POD_NAME: "pod-primary",
      POD_NAME: "pod-alias",
      BM_NODE_NAME: "node-primary",
      NODE_NAME: "node-alias",
      BETTERMOST_WORKSPACE_ROOT: "/primary/ws",
      WORKSPACE_ROOT: "/alias/ws",
    });
    expect(withPrimaryOverride.bettermostUrl).toBe(
      "wss://primary.example/api/v4/harness/runner/ws",
    );
    expect(withPrimaryOverride.envId).toBe("env-primary");
    expect(withPrimaryOverride.podName).toBe("pod-primary");
    expect(withPrimaryOverride.nodeName).toBe("node-primary");
    expect(withPrimaryOverride.workspaceRoot).toBe("/primary/ws");
  });

  it("expands ~ in CODEX_HOME, HARNESS_STATE_DIR, and BETTERMOST_WORKSPACE_ROOT", () => {
    const config = loadConfig({
      BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "tok",
      BM_ENV_ID: "env_1",
      CODEX_HOME: "~/.codex-custom",
      HARNESS_STATE_DIR: "~/runner-state",
      BETTERMOST_WORKSPACE_ROOT: "~/ws",
      CODEX_BINARY_PATH: "/usr/local/bin/codex",
      CODEX_LAUNCH_ARGS: "--config foo=bar",
      HARNESS_IDLE_TTL_MS: "1800000",
      HARNESS_DELTA_FLUSH_MS: "45",
      HARNESS_HEARTBEAT_MS: "20000",
    });

    expect(config.codexHome).toBe(path.join(os.homedir(), ".codex-custom"));
    expect(config.stateDir).toBe(path.join(os.homedir(), "runner-state"));
    expect(config.workspaceRoot).toBe(path.join(os.homedir(), "ws"));
    expect(config.codexBinaryPath).toBe("/usr/local/bin/codex");
    expect(config.codexLaunchArgs).toBe("--config foo=bar");
    expect(config.idleSessionTtlMs).toBe(1_800_000);
    expect(config.warmThreadTtlMs).toBe(0);
    expect(config.deltaFlushMs).toBe(45);
    expect(config.heartbeatMs).toBe(20_000);
  });

  it("enforces wss:// for non-loopback hosts unless BETTERMOST_ALLOW_INSECURE_WS=true, and requires BM_ENV_ID", () => {
    // Plaintext ws:// to loopback is allowed
    expect(
      loadConfig({
        BETTERMOST_URL: "ws://127.0.0.1:8065/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "env_1",
      }).bettermostUrl,
    ).toBe("ws://127.0.0.1:8065/api/v4/harness/runner/ws");

    expect(
      loadConfig({
        BETTERMOST_URL: "ws://[::1]:8065/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "env_1",
      }).bettermostUrl,
    ).toBe("ws://[::1]:8065/api/v4/harness/runner/ws");

    // Plaintext ws:// to remote host is rejected by default
    expect(() =>
      loadConfig({
        BETTERMOST_URL: "ws://bettermost.internal:8065/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "env_1",
      }),
    ).toThrow(/wss:\/\//);

    // DNS hostname starting with "127." must NOT be treated as loopback IPv4!
    expect(() =>
      loadConfig({
        BETTERMOST_URL: "ws://127.evil.com/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "env_1",
      }),
    ).toThrow(/wss:\/\//);

    // Explicit opt-in allows plaintext ws:// (e.g. in-cluster K8s service)
    expect(
      loadConfig({
        BETTERMOST_URL: "ws://bettermost.internal:8065/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "env_1",
        BETTERMOST_ALLOW_INSECURE_WS: "true",
      }).bettermostUrl,
    ).toBe("ws://bettermost.internal:8065/api/v4/harness/runner/ws");

    // Missing BM_ENV_ID / BETTERMOST_ENVIRONMENT_ID is rejected
    expect(() =>
      loadConfig({
        BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
      }),
    ).toThrow(/BM_ENV_ID/);
  });

  it("rejects missing BETTERMOST_URL, missing BETTERMOST_RUNNER_TOKEN, non-ws URLs, and invalid durations", () => {
    expect(() => loadConfig({ BETTERMOST_RUNNER_TOKEN: "tok", BM_ENV_ID: "e1" })).toThrow(
      /BETTERMOST_URL/,
    );
    expect(() =>
      loadConfig({
        BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
        BM_ENV_ID: "e1",
      }),
    ).toThrow(/BETTERMOST_RUNNER_TOKEN/);
    expect(() =>
      loadConfig({
        BETTERMOST_URL: "https://chat.example.com/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "e1",
      }),
    ).toThrow(/ws:\/\/ or wss:\/\//);
    expect(() =>
      loadConfig({
        BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "e1",
        HARNESS_DELTA_FLUSH_MS: "0",
      }),
    ).toThrow(/HARNESS_DELTA_FLUSH_MS/);
    expect(() =>
      loadConfig({
        BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "e1",
        HARNESS_HEARTBEAT_MS: "not-a-number",
      }),
    ).toThrow(/HARNESS_HEARTBEAT_MS/);
  });

  it("parses Claude and OpenCode optional config variables and validates OPENCODE_SERVER_URL / OPENCODE_START_TIMEOUT_MS", () => {
    const config = loadConfig({
      BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "tok",
      BM_ENV_ID: "env_1",
      HARNESS_STATE_DIR: "/srv/state",
      CLAUDE_BIN: "/opt/bin/claude",
      CLAUDE_CONFIG_DIR: "~/custom-claude",
      OPENCODE_BIN: "/opt/bin/opencode",
      OPENCODE_HOME: "~/custom-opencode",
      OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
      OPENCODE_START_TIMEOUT_MS: "20000",
    });

    expect(config.claudeBin).toBe("/opt/bin/claude");
    expect(config.claudeConfigDir).toBe(path.join(os.homedir(), "custom-claude"));
    expect(config.opencodeBin).toBe("/opt/bin/opencode");
    expect(config.opencodeHome).toBe(path.join(os.homedir(), "custom-opencode"));
    expect(config.opencodeServerUrl).toBe("http://127.0.0.1:4096");
    expect(config.opencodeStartTimeoutMs).toBe(20_000);

    expect(() =>
      loadConfig({
        BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "env_1",
        OPENCODE_SERVER_URL: "ftp://bad-scheme",
      }),
    ).toThrow(/OPENCODE_SERVER_URL/);

    expect(() =>
      loadConfig({
        BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "tok",
        BM_ENV_ID: "env_1",
        OPENCODE_START_TIMEOUT_MS: "0",
      }),
    ).toThrow(/OPENCODE_START_TIMEOUT_MS/);
  });

  it("parses the Antigravity CLI channel and optional binary override", () => {
    const base = {
      BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "tok",
      BM_ENV_ID: "env_1",
    };
    const config = loadConfig({
      ...base,
      BM_ANTIGRAVITY_CLI_CHANNEL: "latest",
      ANTIGRAVITY_BIN: " ~/bin/agy ",
    });
    expect(config.antigravityCliChannel).toBe("latest");
    expect(config.antigravityBin).toBe(path.join(os.homedir(), "bin", "agy"));

    expect(() => loadConfig({ ...base, BM_ANTIGRAVITY_CLI_CHANNEL: "nightly" })).toThrow(
      /BM_ANTIGRAVITY_CLI_CHANNEL must be "pinned" or "latest"/,
    );
  });

  it("CLAUDE_BIN overrides the bundled binary", () => {
    expect(
      loadConfig({
        BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
        BETTERMOST_RUNNER_TOKEN: "t",
        BM_ENV_ID: "e",
        CLAUDE_BIN: "/opt/claude",
      }).claudeBin,
    ).toBe("/opt/claude");
  });

  it("parses optional ACP Registry agent configuration and flags", () => {
    const config = loadConfig({
      BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "tok",
      BM_ENV_ID: "env_1",
      BM_ACP_AGENTS: JSON.stringify([
        {
          id: "github-copilot-cli",
          displayName: "GitHub Copilot",
          source: "local",
          command: "/usr/local/bin/copilot",
          args: ["--acp"],
          allowedEnv: ["GITHUB_TOKEN"],
        },
      ]),
      BM_ACP_REGISTRY_MANIFEST: "~/acp/registry.json",
      BM_ACP_ALLOW_PACKAGE_RUNNERS: "true",
      BM_ACP_DISCOVER_PATH: "1",
    });

    expect(config.acpAgents).toHaveLength(1);
    expect(config.acpAgents?.[0]?.id).toBe("github-copilot-cli");
    expect(config.acpRegistryManifestPath).toBe(path.join(os.homedir(), "acp", "registry.json"));
    expect(config.acpAllowPackageRunners).toBe(true);
    expect(config.acpDiscoverPath).toBe(true);
  });

  it("parses BM_BACKGROUND_COMPACTION_ENABLED with safe false default", () => {
    const base = {
      BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "t",
      BM_ENV_ID: "e",
    };
    expect(loadConfig(base).backgroundCompactionEnabled).toBe(false);
    expect(loadConfig({ ...base, BM_BACKGROUND_COMPACTION_ENABLED: "false" }).backgroundCompactionEnabled).toBe(false);
    expect(loadConfig({ ...base, BM_BACKGROUND_COMPACTION_ENABLED: "true" }).backgroundCompactionEnabled).toBe(true);
    expect(loadConfig({ ...base, BM_BACKGROUND_COMPACTION_ENABLED: "1" }).backgroundCompactionEnabled).toBe(true);
  });

  it("parses BM_AUTO_UPDATE_PROVIDERS with conservative default false", () => {
    const base = {
      BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "tok",
      BM_ENV_ID: "env_1",
    };
    expect(loadConfig(base).autoUpdateProviders).toBe(false);
    expect(loadConfig({ ...base, BM_AUTO_UPDATE_PROVIDERS: "true" }).autoUpdateProviders).toBe(
      true,
    );
    expect(loadConfig({ ...base, BM_AUTO_UPDATE_PROVIDERS: "1" }).autoUpdateProviders).toBe(true);
    expect(loadConfig({ ...base, BM_AUTO_UPDATE_PROVIDERS: "false" }).autoUpdateProviders).toBe(
      false,
    );
  });

  it("parses RUNNER_IDLE_SESSION_TTL_MS, HARNESS_IDLE_TTL_MS alias, and RUNNER_WARM_THREAD_TTL_MS", () => {
    const base = {
      BETTERMOST_URL: "wss://chat.example.com/api/v4/harness/runner/ws",
      BETTERMOST_RUNNER_TOKEN: "tok",
      BM_ENV_ID: "env_1",
    };

    // RUNNER_IDLE_SESSION_TTL_MS takes precedence over legacy HARNESS_IDLE_TTL_MS and disables default warm window
    const primary = loadConfig({
      ...base,
      RUNNER_IDLE_SESSION_TTL_MS: "60000",
      HARNESS_IDLE_TTL_MS: "180000",
    });
    expect(primary.idleSessionTtlMs).toBe(60_000);
    expect(primary.warmThreadTtlMs).toBe(0);

    // Explicit RUNNER_WARM_THREAD_TTL_MS overrides warm retention independently
    const withWarm = loadConfig({
      ...base,
      RUNNER_IDLE_SESSION_TTL_MS: "60000",
      RUNNER_WARM_THREAD_TTL_MS: "300000",
    });
    expect(withWarm.idleSessionTtlMs).toBe(60_000);
    expect(withWarm.warmThreadTtlMs).toBe(300_000);

    // 0 cleanly disables idle session release and/or warm retention
    const disabled = loadConfig({
      ...base,
      RUNNER_IDLE_SESSION_TTL_MS: "0",
      RUNNER_WARM_THREAD_TTL_MS: "0",
    });
    expect(disabled.idleSessionTtlMs).toBe(0);
    expect(disabled.warmThreadTtlMs).toBe(0);

    // Negative / non-integer values are rejected
    expect(() => loadConfig({ ...base, RUNNER_IDLE_SESSION_TTL_MS: "-1" })).toThrow(
      /RUNNER_IDLE_SESSION_TTL_MS/,
    );
    expect(() => loadConfig({ ...base, RUNNER_WARM_THREAD_TTL_MS: "abc" })).toThrow(
      /RUNNER_WARM_THREAD_TTL_MS/,
    );
  });
});
