import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { DriverAuthRuntimeConfig, HarnessDriver } from "../src/core/driver.js";
import { ProviderAuthManager } from "../src/core/providerAuthManager.js";
import {
  ANTIGRAVITY_CALLBACK_REDIRECT_URI,
  agyLoginResponse,
  antigravityManagedAuthPath,
  parseAgyCodeAuthorizeUrl,
  writeManagedAntigravityAuth,
} from "../src/drivers/antigravity/auth.js";
import {
  ANTIGRAVITY_MANAGED_AUTH_FILENAME,
  readManagedAntigravityAuth,
} from "../src/drivers/antigravity/env.js";
import type {
  AgentProviderAuthStatus,
  AgentProviderInstance,
  RunnerProviderAuthProgressPayload,
} from "../src/protocol/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, "fixtures", "antigravity");
const fakeAgyPath = path.join(here, "helpers", "fakeAgy.mjs");
const loginStdoutFixture = fs.readFileSync(path.join(fixturesDir, "login-stdout.txt"), "utf8");
const loginAuthorizeLine = loginStdoutFixture
  .split("\n")
  .map((l) => l.trim())
  .find((l) => l.startsWith("https://accounts.google.com/"))!;

function makeFakeAntigravityDriver(
  runtimeCfg: DriverAuthRuntimeConfig,
  opts?: {
    readonly onRefresh?: () => void;
    readonly hasActiveTurns?: () => boolean;
    readonly beginAuthExclusive?: () => (() => void) | undefined;
  },
): HarnessDriver {
  return {
    driverKind: "antigravity",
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
      authMethods: ["browser_callback", "upstream_api_key", "sign_out"],
      runtimeModes: ["approval-required", "full-access"],
      interactionModes: ["default"],
    },
    setEventListener: () => {},
    probe: async () => ({
      driverKind: "antigravity",
      instanceKey: "default",
      displayName: "Antigravity",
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
        supportsReasoning: true,
        supportsResume: true,
        supportsAttachments: false,
        authMethods: ["browser_callback", "upstream_api_key", "sign_out"],
        runtimeModes: ["approval-required", "full-access"],
        interactionModes: ["default"],
      },
      models: [],
      updatedAt: Date.now(),
    }),
    ensureSession: async () => {},
    startTurn: async () => ({}),
    steerTurn: async () => {},
    interruptTurn: async () => {},
    respondRequest: async () => {},
    unloadThread: async () => {},
    generateTitle: async () => "",
    getAuthRuntimeConfig: () => runtimeCfg,
    refreshAfterAuthChange: async () => {
      opts?.onRefresh?.();
    },
    ...(opts?.hasActiveTurns ? { hasActiveTurns: opts.hasActiveTurns } : {}),
    ...(opts?.beginAuthExclusive ? { beginAuthExclusive: opts.beginAuthExclusive } : {}),
    shutdown: async () => {},
  };
}

function makeInventoryProvider(authStatus: AgentProviderAuthStatus): AgentProviderInstance {
  return {
    driver_kind: "antigravity",
    instance_key: "default",
    display_name: "Antigravity",
    enabled: true,
    status: "ready",
    auth_status: authStatus,
    capabilities: {
      supports_steer: true,
      supports_interrupt: true,
      supports_plan_mode: false,
      supports_approvals: true,
      supports_user_input: false,
      supports_reasoning: true,
      supports_resume: true,
      supports_attachments: false,
      auth_methods: ["browser_callback", "upstream_api_key", "sign_out"],
    },
    models: authStatus === "authenticated" ? [{ id: "gemini-2.5-pro", display_name: "Gemini 2.5 Pro" }] : [],
    update_at: Date.now(),
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("parseAgyCodeAuthorizeUrl", () => {
  it("accepts the recorded Google OAuth authorize URL from login-stdout.txt (including leading indent)", () => {
    const rawLine = loginStdoutFixture
      .split("\n")
      .find((l) => l.includes("accounts.google.com"))!;
    const parsed = parseAgyCodeAuthorizeUrl(rawLine);
    expect(parsed).toEqual({
      authorizeUrl: loginAuthorizeLine,
      state: "S4XnHtXzPP7_eqAiJyvSqA",
    });
  });

  it("rejects wrong origin, /o/oauth2/v2/auth, loopback redirect_uri, duplicate state, missing/wrong response_type, and whitespace in state", () => {
    const base =
      "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc_123";
    expect(parseAgyCodeAuthorizeUrl(base)).toEqual({
      authorizeUrl: base,
      state: "abc_123",
    });

    const invalidCases = [
      // Wrong origin / scheme / userinfo / port
      "https://evil.example/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      "http://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      "https://user:pass@accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      "https://accounts.google.com:8443/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      // Wrong path
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      "https://accounts.google.com/o/oauth2/v2/../auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      // Loopback or wrong redirect_uri
      "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fcallback&state=abc",
      "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Fother&state=abc",
      // Duplicate state
      "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=a&state=b",
      // Missing / empty / oversized / whitespace state
      "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",
      "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=",
      `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${"x".repeat(513)}`,
      "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=a%20b",
      // Missing / wrong / duplicate response_type
      "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      "https://accounts.google.com/o/oauth2/auth?response_type=token&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      "https://accounts.google.com/o/oauth2/auth?response_type=code&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      // Fragment (including bare trailing #) or control/newline chars
      `${base}#frag`,
      `${base}#`,
      `${base}\nhttps://evil.example`,
      `Open ${base}`,
    ];

    for (const candidate of invalidCases) {
      expect(parseAgyCodeAuthorizeUrl(candidate), `should reject: ${candidate}`).toBeUndefined();
    }
  });
});

describe("agyLoginResponse", () => {
  it("accepts bare codes and valid Antigravity callback URLs", () => {
    expect(agyLoginResponse({ state: "S" }, "4/0Ab-x_y.z")).toBe("4/0Ab-x_y.z");
    expect(agyLoginResponse({ state: "S" }, "  4/0Ab-x_y.z~1  ")).toBe("4/0Ab-x_y.z~1");
    expect(
      agyLoginResponse(
        { state: "S" },
        "https://antigravity.google/oauth-callback?state=S&code=C",
      ),
    ).toBe("https://antigravity.google/oauth-callback?state=S&code=C");
  });

  it("rejects mismatched state, newlines, internal whitespace, wrong origin, and malformed inputs", () => {
    const rejected = [
      "",
      "   ",
      "a\nb",
      "4/0Ab-x_y.z\n",
      "4/0Ab-x_y.z\r\n",
      "4/0Ab x_y.z",
      "4/0Ab\tx_y.z",
      "4/0Ab\u0000x",
      "https://antigravity.google/oauth-callback?state=OTHER&code=C",
      "https://evil.example/oauth-callback?state=S&code=C",
      "http://antigravity.google/oauth-callback?state=S&code=C",
      "https://antigravity.google:8443/oauth-callback?state=S&code=C",
      "https://user:pass@antigravity.google/oauth-callback?state=S&code=C",
      "https://antigravity.google/other?state=S&code=C",
      "https://antigravity.google/oauth-callback?state=S&code=C#frag",
      "https://antigravity.google/oauth-callback?state=S&code=C#",
      "https://antigravity.google/oauth-callback?state=S&state=S&code=C",
      "https://antigravity.google/oauth-callback?state=S&code=C&code=D",
      "https://antigravity.google/oauth-callback?state=S&code=",
      "https://antigravity.google/oauth-callback?state=S",
      "https://antigravity.google/oauth-callback?state=S&error=access_denied",
      "x".repeat(2049),
    ];

    for (const candidate of rejected) {
      expect(agyLoginResponse({ state: "S" }, candidate), `should reject: ${JSON.stringify(candidate)}`).toBeUndefined();
    }
  });
});

describe("ProviderAuthManager Antigravity flows", () => {
  it("completes browser_callback end-to-end, rejects invalid paste without touching stdin, and writes 0600 managed auth", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-login-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      const stdinLogPath = path.join(tmpDir, "stdin.log");
      const argvLogPath = path.join(tmpDir, "argv.json");
      const envLogPath = path.join(tmpDir, "env.json");
      const fakeLoginBin = path.join(tmpDir, "fake-agy-login.mjs");

      await fsPromises.writeFile(
        fakeLoginBin,
        [
          "#!/usr/bin/env node",
          'import * as fs from "node:fs";',
          'import { createInterface } from "node:readline";',
          `fs.writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)));`,
          `fs.writeFileSync(${JSON.stringify(envLogPath)}, JSON.stringify({ GEMINI_HOME: process.env.GEMINI_HOME, AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE, SSH_CONNECTION: process.env.SSH_CONNECTION }));`,
          `const fixture = fs.readFileSync(${JSON.stringify(path.join(fixturesDir, "login-stdout.txt"))}, "utf8");`,
          "process.stdout.write(fixture);",
          "const rl = createInterface({ input: process.stdin });",
          'rl.on("line", (line) => {',
          `  fs.appendFileSync(${JSON.stringify(stdinLogPath)}, line + "\\n");`,
          "  process.exit(0);",
          "});",
        ].join("\n"),
        { mode: 0o755 },
      );

      const events: RunnerProviderAuthProgressPayload[] = [];
      let refreshed = 0;
      const driver = makeFakeAntigravityDriver(
        {
          driverKind: "antigravity",
          binaryPath: fakeLoginBin,
          childEnv: { PATH: process.env.PATH ?? "" },
          workspaceRoot: tmpDir,
          geminiHome,
        },
        { onRefresh: () => { refreshed++; } },
      );

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("authenticated")],
        emitProgress: (e) => events.push(e),
      });

      await mgr.handleStart({
        attempt_id: "agy_cb_1",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "browser_callback",
      });

      await waitForCondition(() => events.some((e) => e.state === "awaiting_callback"));
      const awaitingEvt = events.find((e) => e.state === "awaiting_callback")!;
      expect(awaitingEvt.authorize_url).toBe(loginAuthorizeLine);
      expect(awaitingEvt.callback_prefix).toBe(ANTIGRAVITY_CALLBACK_REDIRECT_URI);

      // Verify spawned args and env
      const spawnedArgv = JSON.parse(await fsPromises.readFile(argvLogPath, "utf8")) as string[];
      expect(spawnedArgv).toEqual(["acp", "--gemini-dir", geminiHome, "--app-data-dir", "antigravity-acp", "--login"]);
      const spawnedEnv = JSON.parse(await fsPromises.readFile(envLogPath, "utf8")) as Record<string, string>;
      expect(spawnedEnv.GEMINI_HOME).toBe(geminiHome);
      expect(spawnedEnv.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
      expect(spawnedEnv.SSH_CONNECTION).toBeTruthy();

      // Invalid pastes (wrong state, two lines, whitespace) MUST be rejected without writing to stdin
      for (const bad of [
        "https://antigravity.google/oauth-callback?state=WRONG_STATE&code=abc",
        "code1\ncode2",
        "bad code with spaces",
      ]) {
        await mgr.handleSubmit({ attempt_id: "agy_cb_1", callback_url: bad });
        const last = events[events.length - 1]!;
        expect(last.state).toBe("awaiting_callback");
        expect(last.error_code).toBe("invalid_callback");
        expect(fs.existsSync(stdinLogPath)).toBe(false);
      }

      // Now submit a valid bare code
      await mgr.handleSubmit({
        attempt_id: "agy_cb_1",
        callback_url: "4/0Ab-x_y.z",
      });

      const finalEvt = events[events.length - 1]!;
      expect(finalEvt.state).toBe("succeeded");
      expect(finalEvt.verification_status).toBe("verified");
      expect(refreshed).toBe(1);

      // Stdin received ONLY the valid code
      expect(await fsPromises.readFile(stdinLogPath, "utf8")).toBe("4/0Ab-x_y.z\n");

      // Managed auth file written as { method: "oauth-personal" } with mode 0600
      const authPath = path.join(geminiHome, ANTIGRAVITY_MANAGED_AUTH_FILENAME);
      expect(readManagedAntigravityAuth(geminiHome)).toEqual({ method: "oauth-personal" });
      const stat = await fsPromises.stat(authPath);
      expect(stat.mode & 0o777).toBe(0o600);
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies upstream_api_key for gemini (0600) and rolls back previous managed auth when vertex fails with -32602", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-apikey-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      const okSessionFixture = path.join(tmpDir, "session-ok.json");
      await fsPromises.writeFile(
        okSessionFixture,
        JSON.stringify([
          { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
          { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "s1", configOptions: [] } } },
        ]),
      );

      const errSessionFixture = path.join(tmpDir, "session-err-32602.json");
      await fsPromises.writeFile(
        errSessionFixture,
        JSON.stringify([
          { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
          { dir: "in", msg: { jsonrpc: "2.0", id: 2, error: { code: -32602, message: "Invalid API key AIzaSyBadVertexKey1234567890" } } },
        ]),
      );

      const events: RunnerProviderAuthProgressPayload[] = [];
      let currentResponses = okSessionFixture;
      const driver = makeFakeAntigravityDriver({
        driverKind: "antigravity",
        binaryPath: fakeAgyPath,
        childEnv: {
          PATH: process.env.PATH ?? "",
          FAKE_AGY_INIT: path.join(fixturesDir, "initialize.json"),
          get FAKE_AGY_RESPONSES() {
            return currentResponses;
          },
        },
        workspaceRoot: tmpDir,
        geminiHome,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("authenticated")],
        emitProgress: (e) => events.push(e),
      });

      // 1. Gemini API key succeeds and writes 0600 file
      await mgr.handleStart({
        attempt_id: "agy_key_gemini",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "gemini",
        api_key: "AIzaSyValidGeminiKey1234567890",
      });

      const geminiEvt = events[events.length - 1]!;
      expect(geminiEvt.state).toBe("succeeded");
      expect(geminiEvt.verification_status).toBe("verified");
      expect(readManagedAntigravityAuth(geminiHome)).toEqual({
        method: "gemini-api-key",
        apiKey: "AIzaSyValidGeminiKey1234567890",
      });
      const stat = await fsPromises.stat(antigravityManagedAuthPath(geminiHome));
      expect(stat.mode & 0o777).toBe(0o600);

      // 2. Vertex API key fails with -32602 -> failed and previous gemini managed file is restored!
      currentResponses = errSessionFixture;
      await mgr.handleStart({
        attempt_id: "agy_key_vertex_fail",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "vertex",
        api_key: "AIzaSyBadVertexKey1234567890",
      });

      const vertexEvt = events[events.length - 1]!;
      expect(vertexEvt.state).toBe("failed");
      expect(vertexEvt.error_code).toBe("verification_failed");
      expect(vertexEvt.error_message ?? "").not.toContain("AIzaSyBadVertexKey1234567890");
      expect(readManagedAntigravityAuth(geminiHome)).toEqual({
        method: "gemini-api-key",
        apiKey: "AIzaSyValidGeminiKey1234567890",
      });
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("sign_out invokes ACP logout when advertised and deletes managed auth file", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-signout-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      await writeManagedAntigravityAuth(geminiHome, { method: "oauth-personal" });

      const logoutFixture = path.join(tmpDir, "logout.json");
      await fsPromises.writeFile(
        logoutFixture,
        JSON.stringify([
          { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "logout", params: {} } },
          { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } },
        ]),
      );
      const logPath = path.join(tmpDir, "acp.jsonl");

      const events: RunnerProviderAuthProgressPayload[] = [];
      let refreshed = 0;
      const driver = makeFakeAntigravityDriver(
        {
          driverKind: "antigravity",
          binaryPath: fakeAgyPath,
          childEnv: {
            PATH: process.env.PATH ?? "",
            FAKE_AGY_INIT: path.join(fixturesDir, "initialize.json"),
            FAKE_AGY_RESPONSES: logoutFixture,
            FAKE_AGY_LOG: logPath,
          },
          workspaceRoot: tmpDir,
          geminiHome,
        },
        { onRefresh: () => { refreshed++; } },
      );

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("unauthenticated")],
        emitProgress: (e) => events.push(e),
      });

      await mgr.handleStart({
        attempt_id: "agy_signout_1",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "sign_out",
      });

      const last = events[events.length - 1]!;
      expect(last.state).toBe("succeeded");
      expect(refreshed).toBe(1);
      expect(readManagedAntigravityAuth(geminiHome)).toBeUndefined();
      expect(fs.existsSync(antigravityManagedAuthPath(geminiHome))).toBe(false);

      const sentMessages = (await fsPromises.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method?: string });
      expect(sentMessages.some((m) => m.method === "logout")).toBe(true);
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("sign_out skips ACP logout when not advertised and still deletes managed auth file", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-signout-nologout-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      await writeManagedAntigravityAuth(geminiHome, { method: "gemini-api-key", apiKey: "AIzaSyKeepOut1234567890" });

      const initNoLogout = path.join(tmpDir, "init-no-logout.json");
      await fsPromises.writeFile(
        initNoLogout,
        JSON.stringify([
          { dir: "out", msg: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 1,
              result: {
                protocolVersion: 1,
                agentCapabilities: {},
                agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
              },
            },
          },
        ]),
      );
      const logPath = path.join(tmpDir, "acp.jsonl");
      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeAntigravityDriver({
        driverKind: "antigravity",
        binaryPath: fakeAgyPath,
        childEnv: {
          PATH: process.env.PATH ?? "",
          FAKE_AGY_INIT: initNoLogout,
          FAKE_AGY_LOG: logPath,
        },
        workspaceRoot: tmpDir,
        geminiHome,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("unauthenticated")],
        emitProgress: (e) => events.push(e),
      });

      await mgr.handleStart({
        attempt_id: "agy_signout_no_cap",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "sign_out",
      });

      expect(events[events.length - 1]?.state).toBe("succeeded");
      expect(fs.existsSync(antigravityManagedAuthPath(geminiHome))).toBe(false);
      const sentMessages = (await fsPromises.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method?: string });
      expect(sentMessages.some((m) => m.method === "logout")).toBe(false);
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects unknown upstream_id, empty api_key, unsupported methods, and busy turns; switches cleanly from gemini to vertex env", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-edge-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      const envCaptureBin = path.join(tmpDir, "env-capture-agy.mjs");
      const capturedEnvPath = path.join(tmpDir, "captured-env.json");
      await fsPromises.writeFile(
        envCaptureBin,
        [
          "#!/usr/bin/env node",
          'import * as fs from "node:fs";',
          'import { createInterface } from "node:readline";',
          `fs.writeFileSync(${JSON.stringify(capturedEnvPath)}, JSON.stringify({ GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null, GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ?? null }));`,
          'createInterface({ input: process.stdin }).on("line", (line) => {',
          "  const msg = JSON.parse(line);",
          '  if (msg.method === "initialize") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake", version: "1.5.25" } } }) + "\\n");',
          '  } else if (msg.method === "session/new") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", configOptions: [] } }) + "\\n");',
          "  }",
          "});",
        ].join("\n"),
        { mode: 0o755 },
      );

      let busy = false;
      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeAntigravityDriver(
        {
          driverKind: "antigravity",
          binaryPath: envCaptureBin,
          childEnv: {
            PATH: process.env.PATH ?? "",
            GEMINI_API_KEY: "AIzaSyStaleGeminiKey0000000000",
          },
          workspaceRoot: tmpDir,
          geminiHome,
        },
        {
          beginAuthExclusive: () => (busy ? undefined : () => {}),
        },
      );

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("authenticated")],
        emitProgress: (e) => events.push(e),
      });

      // Unknown upstream_id
      await mgr.handleStart({
        attempt_id: "agy_bad_upstream",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "openai",
        api_key: "sk-test",
      });
      expect(events[events.length - 1]?.error_code).toBe("invalid_input");

      // Empty API key
      await mgr.handleStart({
        attempt_id: "agy_empty_key",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "gemini",
        api_key: "   ",
      });
      expect(events[events.length - 1]?.error_code).toBe("invalid_input");

      // Unsupported method
      await mgr.handleStart({
        attempt_id: "agy_unsupported_method",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "device_code",
      });
      expect(events[events.length - 1]?.error_code).toBe("unsupported");

      // Busy when active turns exist
      busy = true;
      await mgr.handleStart({
        attempt_id: "agy_busy",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "vertex",
        api_key: "AIzaSyVertexKey123456789012345",
      });
      expect(events[events.length - 1]?.error_code).toBe("busy");

      // Vertex succeeds and strips stale GEMINI_API_KEY from verification env
      busy = false;
      await mgr.handleStart({
        attempt_id: "agy_vertex_ok",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "vertex",
        api_key: "AIzaSyVertexKey123456789012345",
      });
      expect(events[events.length - 1]?.state).toBe("succeeded");
      expect(events[events.length - 1]?.verification_status).toBe("verified");
      expect(readManagedAntigravityAuth(geminiHome)).toEqual({
        method: "agent-platform",
        apiKey: "AIzaSyVertexKey123456789012345",
      });
      const captured = JSON.parse(await fsPromises.readFile(capturedEnvPath, "utf8")) as {
        GEMINI_API_KEY: string | null;
        GOOGLE_API_KEY: string | null;
      };
      expect(captured).toEqual({
        GEMINI_API_KEY: null,
        GOOGLE_API_KEY: "AIzaSyVertexKey123456789012345",
      });
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("sign_out fails when ACP logout fails and provider still probes as authenticated", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-signout-fail-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      await writeManagedAntigravityAuth(geminiHome, { method: "oauth-personal" });

      const logoutErrFixture = path.join(tmpDir, "logout-err.json");
      await fsPromises.writeFile(
        logoutErrFixture,
        JSON.stringify([
          { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "logout", params: {} } },
          { dir: "in", msg: { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "logout failed" } } },
        ]),
      );

      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeAntigravityDriver({
        driverKind: "antigravity",
        binaryPath: fakeAgyPath,
        childEnv: {
          PATH: process.env.PATH ?? "",
          FAKE_AGY_INIT: path.join(fixturesDir, "initialize.json"),
          FAKE_AGY_RESPONSES: logoutErrFixture,
        },
        workspaceRoot: tmpDir,
        geminiHome,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        // Still authenticated because agy's OAuth tokens were not cleared
        probeAndPublish: async () => [makeInventoryProvider("authenticated")],
        emitProgress: (e) => events.push(e),
      });

      await mgr.handleStart({
        attempt_id: "agy_signout_still_authed",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "sign_out",
      });

      const last = events[events.length - 1]!;
      expect(last.state).toBe("failed");
      expect(last.error_code).toBe("internal");
      expect(last.error_message).toBe("Unable to sign out of Antigravity.");
      // Ownership metadata must be preserved so settings still shows Sign out for retry.
      expect(readManagedAntigravityAuth(geminiHome)).toEqual({ method: "oauth-personal" });
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("sign_out fails on inconclusive probe (unknown/error) instead of reporting verified success", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-signout-inconclusive-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      await writeManagedAntigravityAuth(geminiHome, { method: "oauth-personal" });

      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeAntigravityDriver({
        driverKind: "antigravity",
        binaryPath: "/nonexistent/agy",
        childEnv: { PATH: process.env.PATH ?? "" },
        workspaceRoot: tmpDir,
        geminiHome,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("unknown")],
        emitProgress: (e) => events.push(e),
      });

      await mgr.handleStart({
        attempt_id: "agy_signout_unknown",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "sign_out",
      });

      const last = events[events.length - 1]!;
      expect(last.state).toBe("failed");
      expect(last.error_code).toBe("internal");
      expect(readManagedAntigravityAuth(geminiHome)).toEqual({ method: "oauth-personal" });
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("holds Antigravity auth gate across abortAllOnDisconnect until login child actually exits", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-disconnect-gate-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      const slowExitBin = path.join(tmpDir, "slow-exit-login.mjs");
      await fsPromises.writeFile(
        slowExitBin,
        [
          "#!/usr/bin/env node",
          'import * as fs from "node:fs";',
          `const fixture = fs.readFileSync(${JSON.stringify(path.join(fixturesDir, "login-stdout.txt"))}, "utf8");`,
          "process.stdout.write(fixture);",
          'process.on("SIGTERM", () => { setTimeout(() => process.exit(0), 120); });',
          "setInterval(() => {}, 1000);",
        ].join("\n"),
        { mode: 0o755 },
      );

      let gateHeld = false;
      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver: HarnessDriver = {
        ...makeFakeAntigravityDriver({
          driverKind: "antigravity",
          binaryPath: slowExitBin,
          childEnv: { PATH: process.env.PATH ?? "" },
          workspaceRoot: tmpDir,
          geminiHome,
        }),
        beginAuthExclusive: () => {
          gateHeld = true;
          return () => {
            gateHeld = false;
          };
        },
      };

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("unauthenticated")],
        emitProgress: (e) => events.push(e),
      });

      await mgr.handleStart({
        attempt_id: "agy_disconnect_gate",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "browser_callback",
      });
      await waitForCondition(() => events.some((e) => e.state === "awaiting_callback"));
      expect(gateHeld).toBe(true);

      mgr.abortAllOnDisconnect();
      // Immediately after SIGTERM, child is still shutting down (120ms delay), so gate must stay held.
      expect(gateHeld).toBe(true);
      await waitForCondition(() => !gateHeld, 3000);
      expect(gateHeld).toBe(false);
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("redacts echoed OAuth authorization code and callback URL from agy --login stderr logs", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-stderr-redact-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      const fakeLoginBin = path.join(tmpDir, "fake-agy-echo-stderr.mjs");

      await fsPromises.writeFile(
        fakeLoginBin,
        [
          "#!/usr/bin/env node",
          'import * as fs from "node:fs";',
          'import { createInterface } from "node:readline";',
          `const fixture = fs.readFileSync(${JSON.stringify(path.join(fixturesDir, "login-stdout.txt"))}, "utf8");`,
          "process.stdout.write(fixture);",
          "const rl = createInterface({ input: process.stdin });",
          'rl.on("line", (line) => {',
          '  process.stderr.write("exchange failed for input: " + line + "\\n");',
          "  process.exit(1);",
          "});",
        ].join("\n"),
        { mode: 0o755 },
      );

      const events: RunnerProviderAuthProgressPayload[] = [];
      const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
      const driver = makeFakeAntigravityDriver({
        driverKind: "antigravity",
        binaryPath: fakeLoginBin,
        childEnv: { PATH: process.env.PATH ?? "" },
        workspaceRoot: tmpDir,
        geminiHome,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("unauthenticated")],
        emitProgress: (e) => events.push(e),
        log: (_level, message, meta) => logs.push({ message, ...(meta ? { meta } : {}) }),
      });

      await mgr.handleStart({
        attempt_id: "agy_cb_redact",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "browser_callback",
      });

      await waitForCondition(() => events.some((e) => e.state === "awaiting_callback"));

      const secretCode = "opaque_secret_oauth_code_98765";
      const secretUrl = `https://antigravity.google/oauth-callback?state=S4XnHtXzPP7_eqAiJyvSqA&code=${secretCode}`;
      await mgr.handleSubmit({
        attempt_id: "agy_cb_redact",
        callback_url: secretUrl,
      });

      const last = events[events.length - 1]!;
      expect(last.state).toBe("failed");
      const stderrLogs = logs.filter((l) => l.message === "Antigravity login stderr");
      expect(stderrLogs.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(stderrLogs);
      expect(serialized).not.toContain(secretCode);
      expect(serialized).not.toContain(secretUrl);
      expect(serialized).toContain("[REDACTED]");
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("sign_out rejects unmanaged external credentials without invoking ACP logout", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "bm-agy-unmanaged-signout-"));
    try {
      const geminiHome = path.join(tmpDir, "gemini");
      await fsPromises.mkdir(geminiHome, { recursive: true });
      const logPath = path.join(tmpDir, "acp.jsonl");

      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeAntigravityDriver({
        driverKind: "antigravity",
        binaryPath: fakeAgyPath,
        childEnv: {
          PATH: process.env.PATH ?? "",
          FAKE_AGY_INIT: path.join(fixturesDir, "initialize.json"),
          FAKE_AGY_LOG: logPath,
        },
        workspaceRoot: tmpDir,
        geminiHome,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("authenticated")],
        emitProgress: (e) => events.push(e),
      });

      await mgr.handleStart({
        attempt_id: "agy_signout_unmanaged",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "sign_out",
      });

      const last = events[events.length - 1]!;
      expect(last.state).toBe("failed");
      expect(last.error_code).toBe("unsupported");
      expect(fs.existsSync(logPath)).toBe(false);
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
