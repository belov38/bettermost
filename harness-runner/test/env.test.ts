import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { buildSanitizedChildEnv, parseLaunchArgs } from "../src/core/env.js";
import {
  buildClaudeChildEnv,
  resolveBundledClaudeBinary,
  resolveClaudeConfigDir,
} from "../src/drivers/claude/env.js";
import { buildCodexChildEnv } from "../src/drivers/codex/env.js";
import { buildOpenCodeChildEnv } from "../src/drivers/opencode/env.js";

describe("shared child env sanitizer (src/core/env.ts)", () => {
  it("strips BETTERMOST_*, BM_*, HARNESS_*, and unknown secrets while retaining safe vars", () => {
    const env = buildSanitizedChildEnv({
      sourceEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/alice",
        LANG: "en_US.UTF-8",
        LC_ALL: "C.UTF-8",
        XDG_CACHE_HOME: "/tmp/cache",
        BETTERMOST_RUNNER_TOKEN: "bm-tok-secret",
        BETTERMOST_SERVER_URL: "https://internal.bettermost",
        BETTERMOST_URL: "wss://internal.bettermost/ws",
        BM_ENV_ID: "env_123",
        HARNESS_STATE_DIR: "/state",
        UNRELATED_SECRET: "must-not-pass",
        CUSTOM_API_KEY: "custom-val",
      },
      allowedPrefixes: ["CUSTOM_"],
    });

    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe("/home/alice");
    expect(env.LC_ALL).toBe("C.UTF-8");
    expect(env.XDG_CACHE_HOME).toBe("/tmp/cache");
    expect(env.CUSTOM_API_KEY).toBe("custom-val");
    expect(env.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(env.BETTERMOST_SERVER_URL).toBeUndefined();
    expect(env.BETTERMOST_URL).toBeUndefined();
    expect(env.BM_ENV_ID).toBeUndefined();
    expect(env.HARNESS_STATE_DIR).toBeUndefined();
    expect(env.UNRELATED_SECRET).toBeUndefined();
  });

  it("refuses to leak BETTERMOST_RUNNER_TOKEN even if listed in extraAllowedEnv", () => {
    const env = buildSanitizedChildEnv({
      sourceEnv: {
        PATH: "/usr/bin",
        BETTERMOST_RUNNER_TOKEN: "secret-token",
        BETTERMOST_SERVER_URL: "https://internal",
        MY_EXTRA_FLAG: "1",
      },
      extraAllowedEnv: ["BETTERMOST_RUNNER_TOKEN", "BETTERMOST_SERVER_URL", "MY_EXTRA_FLAG"],
    });

    expect(env.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(env.BETTERMOST_SERVER_URL).toBeUndefined();
    expect(env.MY_EXTRA_FLAG).toBe("1");
  });

  it("tokenizes launch args preserving quoted values", () => {
    expect(parseLaunchArgs(`--foo "bar baz" 'qux quux'`)).toEqual([
      "--foo",
      "bar baz",
      "qux quux",
    ]);
  });

  it("appends sanitized BETTERMOST_EXTRA_PATH entries after image PATH while stripping BETTERMOST_EXTRA_PATH", () => {
    const env = buildSanitizedChildEnv({
      sourceEnv: {
        PATH: "/opt/harness-clis/node_modules/.bin:/usr/bin:/bin",
        BETTERMOST_WORKSPACE_ROOT: "/workspace",
        BETTERMOST_EXTRA_PATH:
          "/opt/shared/bin:/workspace/evil:/tmp/bad:/opt/tools/bin:/usr/bin:relative:/opt/shared/../escape",
      },
    });

    expect(env.PATH).toBe(
      "/opt/harness-clis/node_modules/.bin:/usr/bin:/bin:/opt/shared/bin:/opt/tools/bin",
    );
    expect(env.BETTERMOST_EXTRA_PATH).toBeUndefined();
  });

  it("propagates BETTERMOST_EXTRA_PATH to all harness driver child envs", () => {
    const sourceEnv = {
      PATH: "/usr/bin:/bin",
      BETTERMOST_EXTRA_PATH: "/opt/shared/bin",
    };
    expect(buildCodexChildEnv({ sourceEnv }).PATH).toBe("/usr/bin:/bin:/opt/shared/bin");
    expect(buildClaudeChildEnv({ sourceEnv }).PATH).toBe("/usr/bin:/bin:/opt/shared/bin");
    expect(buildOpenCodeChildEnv({ sourceEnv, opencodeHome: "/workspace/.opencode" }).PATH).toBe(
      "/usr/bin:/bin:/opt/shared/bin",
    );
  });
});

describe("Claude child env (src/drivers/claude/env.ts)", () => {
  it("isolates via CLAUDE_CONFIG_DIR without mutating HOME and strips CLAUDECODE + runner secrets", () => {
    const env = buildClaudeChildEnv({
      sourceEnv: {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        ANTHROPIC_API_KEY: "sk-ant-test-key",
        CLAUDECODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        CLAUDE_CODE_SSE_PORT: "12345",
        BETTERMOST_RUNNER_TOKEN: "runner-secret",
        BETTERMOST_SERVER_URL: "https://chat.internal",
        RANDOM_SECRET: "nope",
      },
      claudeConfigDir: "/state/claude",
    });

    expect(env.HOME).toBe("/home/runner");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/state/claude");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-test-key");
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(env.CLAUDE_CODE_SSE_PORT).toBeUndefined();
    expect(env.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(env.BETTERMOST_SERVER_URL).toBeUndefined();
    expect(env.RANDOM_SECRET).toBeUndefined();
  });

  it("resolves CLAUDE_CONFIG_DIR from explicit option, then sourceEnv, then stateDir/claude, then ~/.claude", () => {
    expect(
      resolveClaudeConfigDir({
        claudeConfigDir: "/explicit/claude",
        stateDir: "/state",
        sourceEnv: { CLAUDE_CONFIG_DIR: "/inherited/claude" },
      }),
    ).toBe("/explicit/claude");

    expect(
      resolveClaudeConfigDir({
        stateDir: "/state",
        sourceEnv: { CLAUDE_CONFIG_DIR: "/inherited/claude" },
      }),
    ).toBe("/inherited/claude");

    expect(
      resolveClaudeConfigDir({
        stateDir: "/state",
        sourceEnv: {},
      }),
    ).toBe(path.resolve("/state", "claude"));

    expect(resolveClaudeConfigDir({ sourceEnv: {} })).toBe(path.join(os.homedir(), ".claude"));
  });
});

describe("OpenCode & Codex child env", () => {
  it("passes both OPENCODE_SERVER_PASSWORD and OPENCODE_PASSWORD, maps OPENCODE_HOME to XDG dirs without mutating HOME, and strips runner secrets (#3, #9)", () => {
    const env = buildOpenCodeChildEnv({
      sourceEnv: {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        OPENAI_API_KEY: "sk-openai",
        ANTHROPIC_API_KEY: "sk-ant",
        OPENCODE_CONFIG_CONTENT: '{"model":"openai/gpt-5"}',
        BETTERMOST_RUNNER_TOKEN: "secret",
        BETTERMOST_SERVER_URL: "https://chat.internal",
      },
      opencodeHome: "/workspace/.bettermost/opencode",
      serverPassword: "random-hex-password",
    });

    expect(env.HOME).toBe("/home/runner");
    expect(env.OPENAI_API_KEY).toBe("sk-openai");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant");
    expect(env.OPENCODE_CONFIG_CONTENT).toBe('{"model":"openai/gpt-5"}');
    expect(env.OPENCODE_SERVER_PASSWORD).toBe("random-hex-password");
    expect(env.OPENCODE_PASSWORD).toBe("random-hex-password");
    expect(env.OPENCODE_HOME).toBe("/workspace/.bettermost/opencode");
    expect(env.XDG_DATA_HOME).toBe(path.join("/workspace/.bettermost/opencode", "data"));
    expect(env.XDG_CONFIG_HOME).toBe(path.join("/workspace/.bettermost/opencode", "config"));
    expect(env.XDG_STATE_HOME).toBe(path.join("/workspace/.bettermost/opencode", "state"));
    expect(env.XDG_CACHE_HOME).toBe(path.join("/workspace/.bettermost/opencode", "cache"));
    expect(env.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(env.BETTERMOST_SERVER_URL).toBeUndefined();
  });

  it("keeps buildCodexChildEnv working via shared sanitizer", () => {
    const env = buildCodexChildEnv({
      sourceEnv: {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "sk-codex",
        BETTERMOST_RUNNER_TOKEN: "secret",
      },
      codexHome: "/state/codex",
    });
    expect(env.OPENAI_API_KEY).toBe("sk-codex");
    expect(env.CODEX_HOME).toBe("/state/codex");
    expect(env.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
  });
});

describe("bundled Claude binary + auto-update", () => {
  it("resolves the glibc SDK binary first on linux", () => {
    const seen: string[] = [];
    const p = resolveBundledClaudeBinary({
      platform: "linux",
      arch: "x64",
      preferMusl: false,
      resolve: (id) => {
        seen.push(id);
        if (id.endsWith("linux-x64/claude")) return "/m/x64/claude";
        throw new Error("nf");
      },
    });
    expect(p).toBe("/m/x64/claude");
    expect(seen[0]).toBe("@anthropic-ai/claude-agent-sdk-linux-x64/claude");
  });
  it("tries musl first when preferred, and falls back to the other", () => {
    const seen: string[] = [];
    const p = resolveBundledClaudeBinary({
      platform: "linux",
      arch: "arm64",
      preferMusl: true,
      resolve: (id) => {
        seen.push(id);
        if (id.endsWith("linux-arm64/claude")) return "/m/arm64/claude";
        throw new Error("nf");
      },
    });
    expect(seen[0]).toBe("@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude");
    expect(p).toBe("/m/arm64/claude");
  });
  it("uses the plain platform package off linux", () => {
    const seen: string[] = [];
    resolveBundledClaudeBinary({
      platform: "darwin",
      arch: "arm64",
      resolve: (id) => {
        seen.push(id);
        return "/d/claude";
      },
    });
    expect(seen).toEqual(["@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"]);
  });
  it("returns undefined when no platform package is installed", () => {
    expect(
      resolveBundledClaudeBinary({
        platform: "linux",
        arch: "arm64",
        resolve: () => {
          throw new Error("nf");
        },
      }),
    ).toBeUndefined();
  });
  it("sets DISABLE_AUTOUPDATER=1 unless the parent set it", () => {
    expect(buildClaudeChildEnv({ sourceEnv: {} }).DISABLE_AUTOUPDATER).toBe("1");
    expect(
      buildClaudeChildEnv({ sourceEnv: { DISABLE_AUTOUPDATER: "0" } }).DISABLE_AUTOUPDATER,
    ).toBe("0");
  });
});

describe("admin-managed agent env (BETTERMOST_AGENT_ENV_KEYS)", () => {
  const sourceEnv = {
    PATH: "/usr/bin",
    BETTERMOST_AGENT_ENV_KEYS: "TOOL_URL, TOOL_PIN,BM_SECRET,BETTERMOST_RUNNER_TOKEN,lower,HARNESS_X",
    BETTERMOST_SECRET_TEMPLATES: '[{"key":"TOOL_PIN","label":"PIN","required":true,"sensitive":true}]',
    BETTERMOST_SHADOWED_TOOL_URL: "user-value",
    BETTERMOST_RUNNER_TOKEN: "runner-token",
    BM_SECRET: "bm",
    HARNESS_X: "h",
    TOOL_URL: "http://tool.internal",
    TOOL_PIN: "1234",
    UNLISTED_SECRET: "nope",
    lower: "x",
  };

  it("passes listed keys and the manifest through every driver, and nothing internal", () => {
    for (const env of [
      buildSanitizedChildEnv({ sourceEnv }),
      buildCodexChildEnv({ sourceEnv }),
      buildClaudeChildEnv({ sourceEnv }),
      buildOpenCodeChildEnv({ sourceEnv }),
    ]) {
      expect(env.TOOL_URL).toBe("http://tool.internal");
      expect(env.TOOL_PIN).toBe("1234");
      expect(env.BETTERMOST_SECRET_TEMPLATES).toBe(sourceEnv.BETTERMOST_SECRET_TEMPLATES);
      expect(env.BETTERMOST_AGENT_ENV_KEYS).toBeUndefined();
      expect(env.BETTERMOST_SHADOWED_TOOL_URL).toBeUndefined();
      expect(env.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
      expect(env.BM_SECRET).toBeUndefined();
      expect(env.HARNESS_X).toBeUndefined();
      expect(env.UNLISTED_SECRET).toBeUndefined();
      expect(env.lower).toBeUndefined();
    }
  });

  it("still honors a driver's forbidden vars", () => {
    const env = buildSanitizedChildEnv({ sourceEnv, forbiddenVars: ["TOOL_PIN"] });
    expect(env.TOOL_PIN).toBeUndefined();
    expect(env.TOOL_URL).toBe("http://tool.internal");
  });

  it("passes nothing extra without the key list", () => {
    const env = buildSanitizedChildEnv({ sourceEnv: { PATH: "/usr/bin", TOOL_URL: "x" } });
    expect(env.TOOL_URL).toBeUndefined();
    expect(env.BETTERMOST_SECRET_TEMPLATES).toBeUndefined();
  });
});
