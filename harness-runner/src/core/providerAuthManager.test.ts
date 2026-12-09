import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";

import { CLAUDE_MANAGED_API_KEY_FILENAME } from "../drivers/claude/env.js";
import type {
  AgentDriverKind,
  AgentProviderAuthStatus,
  AgentProviderInstance,
  RunnerProviderAuthProgressPayload,
} from "../protocol/types.js";
import { atomicWriteFile0600, recordCodexAuthOwnership } from "./authOwnership.js";
import type { DriverAuthRuntimeConfig, HarnessDriver } from "./driver.js";
import {
  defaultDeliverLoopbackCallback,
  ProviderAuthManager,
  parseCodexCallbackOutput,
  parseCodexDeviceCodeOutput,
  validateLocalSuccessRedirect,
  validatePastedCallbackUrl,
  type CallbackDeliveryParams,
} from "./providerAuthManager.js";

const SAMPLE_DEVICE_OUTPUT = `
Welcome to Codex [v0.174.0]
Follow these steps to sign in with ChatGPT using device code authorization:

1. Open this link in your browser and sign in to your account
   https://auth.openai.com/codex/device

2. Enter this one-time code (expires in 15 minutes)
   NJ3D-5WV0P
`;

const SAMPLE_CALLBACK_OUTPUT = `
Starting local login server on http://localhost:1455.
If your browser did not open, navigate to this URL to authenticate:

https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=Rw4yr3V-3FfsqpuSccI49SXTX5DASAZGIEee_G_MWDQ&code_challenge_method=S256&state=lKJj_GfxOnY5XlAtWWQOoxXPmcXQ2b_Xj_7csQamngY&scope=openid+profile+email
`;

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  writtenStdin = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk) => {
      this.writtenStdin += chunk.toString("utf8");
    });
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true;
    this.signalCode = signal ?? "SIGTERM";
    this.emit("exit", null, this.signalCode);
    return true;
  }

  finish(code: number): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

function makeFakeDriver(
  driverKind: AgentDriverKind,
  runtimeCfg: DriverAuthRuntimeConfig,
  onRefresh?: () => void,
): HarnessDriver {
  return {
    driverKind,
    capabilities: {
      supportsMultipleProviderThreadsPerSession: true,
      supportsSteer: true,
      supportsInterrupt: true,
      supportsPlanMode: true,
      supportsApprovals: true,
      supportsUserInput: true,
      supportsReasoning: true,
      supportsResume: true,
      supportsAttachments: false,
      runtimeModes: ["full-access"],
      interactionModes: ["default"],
    },
    setEventListener: () => {},
    probe: async () => ({
      driverKind,
      instanceKey: "default",
      displayName: driverKind,
      enabled: true,
      status: "ready",
      authStatus: "authenticated",
      capabilities: {
        supportsMultipleProviderThreadsPerSession: true,
        supportsSteer: true,
        supportsInterrupt: true,
        supportsPlanMode: true,
        supportsApprovals: true,
        supportsUserInput: true,
        supportsReasoning: true,
        supportsResume: true,
        supportsAttachments: false,
        runtimeModes: ["full-access"],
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
      onRefresh?.();
    },
    shutdown: async () => {},
  };
}

function makeInventoryProvider(
  driverKind: AgentDriverKind,
  authStatus: AgentProviderAuthStatus,
  modelIds: ReadonlyArray<string> = ["model-0"],
): AgentProviderInstance {
  return {
    driver_kind: driverKind,
    instance_key: "default",
    display_name: driverKind,
    enabled: true,
    status: "ready",
    auth_status: authStatus,
    capabilities: {
      supports_steer: true,
      supports_interrupt: true,
      supports_plan_mode: true,
      supports_approvals: true,
      supports_user_input: true,
      supports_reasoning: true,
      supports_resume: true,
      supports_attachments: false,
    },
    models: modelIds.map((id) => ({ id, display_name: id })),
    update_at: Date.now(),
  };
}

describe("ProviderAuthManager parsers and validators", () => {
  it("parses real Codex device-auth output and rejects untrusted origins", () => {
    const parsed = parseCodexDeviceCodeOutput(SAMPLE_DEVICE_OUTPUT);
    assert.ok(parsed);
    assert.equal(parsed.verificationUri, "https://auth.openai.com/codex/device");
    assert.equal(parsed.userCode, "NJ3D-5WV0P");
    assert.equal(parsed.expiresInSeconds, 900);

    const untrusted = parseCodexDeviceCodeOutput(
      "Open https://evil.example.com/device\nNJ3D-5WV0P\n",
    );
    assert.equal(untrusted, undefined);
  });

  it("parses real Codex callback output with PKCE and rejects non-loopback redirect_uri", () => {
    const parsed = parseCodexCallbackOutput(SAMPLE_CALLBACK_OUTPUT);
    assert.ok(parsed);
    assert.equal(parsed.expectedPort, 1455);
    assert.equal(parsed.expectedPath, "/auth/callback");
    assert.equal(parsed.expectedState, "lKJj_GfxOnY5XlAtWWQOoxXPmcXQ2b_Xj_7csQamngY");
    assert.equal(parsed.callbackPrefix, "http://127.0.0.1:1455/auth/callback");

    const badRedirect = parseCodexCallbackOutput(
      "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F169.254.169.254%3A80%2Flatest&code_challenge=abc&code_challenge_method=S256&state=xyz",
    );
    assert.equal(badRedirect, undefined);
  });

  it("validates pasted callback URLs strictly including denial cardinality (P2-2)", () => {
    const contract = parseCodexCallbackOutput(SAMPLE_CALLBACK_OUTPUT)!;

    const validLocalhost = validatePastedCallbackUrl(
      `http://localhost:1455/auth/callback?code=auth_code_1&state=${contract.expectedState}`,
      contract,
    );
    assert.deepEqual(validLocalhost, {
      ok: true,
      code: "auth_code_1",
      state: contract.expectedState,
    });

    // Reject non-loopback SSRF, wrong port, fragment, credentials, duplicates, malformed denials
    for (const bad of [
      `http://169.254.169.254:1455/auth/callback?code=x&state=${contract.expectedState}`,
      `http://127.0.0.1:9999/auth/callback?code=x&state=${contract.expectedState}`,
      `http://127.0.0.1:1455/other?code=x&state=${contract.expectedState}`,
      `http://user:pass@127.0.0.1:1455/auth/callback?code=x&state=${contract.expectedState}`,
      `http://127.0.0.1:1455/auth/callback?code=x&state=${contract.expectedState}#frag`,
      `http://127.0.0.1:1455/auth/callback?code=x&code=y&state=${contract.expectedState}`,
      `http://127.0.0.1:1455/auth/callback?code=x&state=${contract.expectedState}&state=${contract.expectedState}`,
      // Malformed denials MUST NOT abort the valid attempt:
      "http://127.0.0.1:1455/auth/callback?error=access_denied",
      `http://127.0.0.1:1455/auth/callback?error=access_denied&code=x&state=${contract.expectedState}`,
      `http://127.0.0.1:1455/auth/callback?error=a&error=b&state=${contract.expectedState}`,
    ]) {
      const res = validatePastedCallbackUrl(bad, contract);
      assert.equal(res.ok, false, `Expected rejection for ${bad}`);
      if (!res.ok) {
        assert.equal(res.errorCode, "invalid_callback");
        assert.notEqual(res.abortAttempt, true);
      }
    }

    // Wrong state returns state_mismatch (keeps session open) even when error is present
    const wrongStateDenial = validatePastedCallbackUrl(
      "http://127.0.0.1:1455/auth/callback?error=access_denied&state=other-attempt-state",
      contract,
    );
    assert.equal(wrongStateDenial.ok, false);
    if (!wrongStateDenial.ok) {
      assert.equal(wrongStateDenial.errorCode, "state_mismatch");
      assert.notEqual(wrongStateDenial.abortAttempt, true);
    }

    // Valid denial with exact matching single state aborts attempt
    const denied = validatePastedCallbackUrl(
      `http://127.0.0.1:1455/auth/callback?error=access_denied&state=${contract.expectedState}`,
      contract,
    );
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.errorCode, "access_denied");
      assert.equal(denied.abortAttempt, true);
    }
  });

  it("handles Codex two-request 302 -> /success loopback lifecycle and rejects arbitrary redirects (P1-4)", async () => {
    assert.equal(validateLocalSuccessRedirect("/success?ok=1", 1455), "/success?ok=1");
    assert.equal(validateLocalSuccessRedirect("http://127.0.0.1:1455/success", 1455), "/success");
    assert.equal(validateLocalSuccessRedirect("https://evil.example.com/success", 1455), undefined);
    assert.equal(validateLocalSuccessRedirect("http://127.0.0.1:9999/success", 1455), undefined);
    assert.equal(validateLocalSuccessRedirect("/admin/delete", 1455), undefined);

    const seenPaths: string[] = [];
    const server = http.createServer((req, res) => {
      seenPaths.push(req.url ?? "");
      if (req.url?.startsWith("/auth/callback")) {
        res.statusCode = 302;
        res.setHeader("Location", "/success?from=callback");
        res.end();
        return;
      }
      if (req.url?.startsWith("/success")) {
        res.statusCode = 200;
        res.end("ok");
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    try {
      const status = await defaultDeliverLoopbackCallback({
        port: addr.port,
        path: "/auth/callback",
        code: "code123",
        state: "state456",
        timeoutMs: 5_000,
      });
      assert.equal(status, 200);
      assert.deepEqual(seenPaths, [
        "/auth/callback?code=code123&state=state456",
        "/success?from=callback",
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Also verify rejecting an external redirect destination
    const evilServer = http.createServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader("Location", "https://evil.example.com/steal");
      res.end();
    });
    await new Promise<void>((resolve) => evilServer.listen(0, "127.0.0.1", () => resolve()));
    const evilAddr = evilServer.address();
    assert.ok(evilAddr && typeof evilAddr !== "string");
    try {
      await assert.rejects(() =>
        defaultDeliverLoopbackCallback({
          port: evilAddr.port,
          path: "/auth/callback",
          code: "code123",
          state: "state456",
          timeoutMs: 5_000,
        }),
      );
    } finally {
      await new Promise<void>((resolve) => evilServer.close(() => resolve()));
    }
  });
});

describe("ProviderAuthManager flows, ownership, rollback, and hygiene", () => {
  it("completes Codex browser_callback end-to-end with strict loopback delivery and idempotent submit", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-codex-"));
    try {
      const child = new FakeChild();
      const events: RunnerProviderAuthProgressPayload[] = [];
      const deliveries: CallbackDeliveryParams[] = [];
      let refreshed = false;

      const driver = makeFakeDriver(
        "codex",
        {
          driverKind: "codex",
          binaryPath: "codex",
          childEnv: {},
          workspaceRoot: tmpDir,
          codexHome: tmpDir,
        },
        () => {
          refreshed = true;
        },
      );

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => child as unknown as ChildProcess,
        deliverCallbackImpl: async (params) => {
          deliveries.push(params);
          await atomicWriteFile0600(path.join(tmpDir, "auth.json"), `{"token":"ok"}\n`);
          setImmediate(() => child.finish(0));
          return 200;
        },
      });

      await mgr.handleStart({
        attempt_id: "auth_cb_1",
        driver_kind: "codex",
        instance_key: "default",
        method: "browser_callback",
      });

      child.stdout.write(SAMPLE_CALLBACK_OUTPUT);
      await new Promise((r) => setImmediate(r));

      await mgr.handleSubmit({
        attempt_id: "auth_cb_1",
        callback_url:
          "http://localhost:1455/auth/callback?code=real_code&state=lKJj_GfxOnY5XlAtWWQOoxXPmcXQ2b_Xj_7csQamngY",
      });

      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]?.port, 1455);
      assert.equal(deliveries[0]?.path, "/auth/callback");
      assert.equal(refreshed, true);
      assert.equal(events[events.length - 1]?.state, "succeeded");
      assert.equal(events[events.length - 1]?.verification_status, "verified");

      // Idempotent second submit
      await mgr.handleSubmit({
        attempt_id: "auth_cb_1",
        callback_url:
          "http://localhost:1455/auth/callback?code=real_code&state=lKJj_GfxOnY5XlAtWWQOoxXPmcXQ2b_Xj_7csQamngY",
      });
      assert.equal(deliveries.length, 1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses to delete externally-created Codex credentials (P1-1)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-codex-own-"));
    try {
      await atomicWriteFile0600(path.join(tmpDir, "auth.json"), `{"token":"terminal-login"}\n`);
      const events: RunnerProviderAuthProgressPayload[] = [];
      let spawned = false;
      const driver = makeFakeDriver("codex", {
        driverKind: "codex",
        binaryPath: "codex",
        childEnv: {},
        workspaceRoot: tmpDir,
        codexHome: tmpDir,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => {
          spawned = true;
          return new FakeChild() as unknown as ChildProcess;
        },
      });

      await mgr.handleStart({
        attempt_id: "auth_codex_signout_ext",
        driver_kind: "codex",
        instance_key: "default",
        method: "sign_out",
      });

      assert.equal(spawned, false);
      assert.equal(events[events.length - 1]?.error_code, "unsupported");

      // Once Bettermost owns auth.json, sign_out succeeds
      await recordCodexAuthOwnership(tmpDir);
      const logoutChild = new FakeChild();
      const mgr2 = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "unauthenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => {
          setImmediate(() => logoutChild.finish(0));
          return logoutChild as unknown as ChildProcess;
        },
      });
      await mgr2.handleStart({
        attempt_id: "auth_codex_signout_owned",
        driver_kind: "codex",
        instance_key: "default",
        method: "sign_out",
      });
      assert.equal(events[events.length - 1]?.state, "succeeded");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("pipes Codex API key via stdin, emits saved_unverified, and restores previous auth on failure (P1-2)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-codex-key-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      await atomicWriteFile0600(authPath, `{"token":"working-prev"}\n`);

      const events: RunnerProviderAuthProgressPayload[] = [];
      let spawnedArgs: ReadonlyArray<string> = [];
      const driver = makeFakeDriver("codex", {
        driverKind: "codex",
        binaryPath: "codex",
        childEnv: {},
        workspaceRoot: tmpDir,
        codexHome: tmpDir,
      });

      const failChild = new FakeChild();
      const mgrFail = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "unauthenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: (_cmd, args) => {
          spawnedArgs = args;
          setImmediate(async () => {
            await atomicWriteFile0600(authPath, `{"token":"corrupted"}\n`);
            failChild.finish(1);
          });
          return failChild as unknown as ChildProcess;
        },
      });

      await mgrFail.handleStart({
        attempt_id: "auth_codex_key_fail",
        driver_kind: "codex",
        instance_key: "default",
        method: "api_key",
        api_key: "sk-bad",
      });
      assert.deepEqual(spawnedArgs, ["login", "--with-api-key"]);
      assert.equal(events[events.length - 1]?.error_code, "verification_failed");
      assert.equal((await fs.readFile(authPath, "utf8")).trim(), `{"token":"working-prev"}`);

      // Success emits saved_unverified honestly
      const okChild = new FakeChild();
      const mgrOk = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => {
          setImmediate(() => okChild.finish(0));
          return okChild as unknown as ChildProcess;
        },
      });
      await mgrOk.handleStart({
        attempt_id: "auth_codex_key_ok",
        driver_kind: "codex",
        instance_key: "default",
        method: "api_key",
        api_key: "sk-good-key",
      });
      assert.equal(okChild.writtenStdin, "sk-good-key\n");
      assert.equal(events[events.length - 1]?.state, "succeeded");
      assert.equal(events[events.length - 1]?.verification_status, "saved_unverified");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("stages and verifies Claude API key before writing, preserving existing key on rejection (P1-2)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-claude-"));
    try {
      const keyPath = path.join(tmpDir, CLAUDE_MANAGED_API_KEY_FILENAME);
      await atomicWriteFile0600(keyPath, "sk-ant-working-old\n");

      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeDriver("claude", {
        driverKind: "claude",
        binaryPath: "claude",
        childEnv: {},
        workspaceRoot: tmpDir,
        claudeConfigDir: tmpDir,
      });

      const mgrReject = new ProviderAuthManager({
        getDriver: (k) => (k === "claude" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("claude", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        verifyClaudeApiKeyImpl: async () => ({ ok: false, reason: "Anthropic rejected this API key." }),
      });

      await mgrReject.handleStart({
        attempt_id: "auth_claude_bad",
        driver_kind: "claude",
        instance_key: "default",
        method: "api_key",
        api_key: "sk-ant-invalid",
      });

      assert.equal(events[events.length - 1]?.error_code, "verification_failed");
      assert.equal((await fs.readFile(keyPath, "utf8")).trim(), "sk-ant-working-old");

      // Valid key replaces cleanly with 0600 perms
      const mgrOk = new ProviderAuthManager({
        getDriver: (k) => (k === "claude" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("claude", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        verifyClaudeApiKeyImpl: async () => ({ ok: true, status: "verified" }),
      });

      await mgrOk.handleStart({
        attempt_id: "auth_claude_ok",
        driver_kind: "claude",
        instance_key: "default",
        method: "api_key",
        api_key: "sk-ant-new-valid",
      });
      assert.equal((await fs.readFile(keyPath, "utf8")).trim(), "sk-ant-new-valid");
      const stat = await fs.stat(keyPath);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.equal(events[events.length - 1]?.state, "succeeded");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies specific OpenCode upstream, rolls back on failure, protects external entries, and refuses corrupt store (P1-1, P1-2, P1-7)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-oc-"));
    try {
      const authPath = path.join(tmpDir, "data", "opencode", "auth.json");
      await atomicWriteFile0600(
        authPath,
        `${JSON.stringify({ openai: { type: "api", key: "sk-terminal-openai" } }, null, 2)}\n`,
      );

      const events: RunnerProviderAuthProgressPayload[] = [];
      let probeModels: string[] = ["openai/gpt-4o"];
      const driver = makeFakeDriver("opencode", {
        driverKind: "opencode",
        binaryPath: "opencode",
        childEnv: {},
        workspaceRoot: tmpDir,
        opencodeHome: tmpDir,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "opencode" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("opencode", "authenticated", probeModels)],
        emitProgress: (evt) => events.push(evt),
      });

      // 1. Adding openrouter when probe ONLY returns openai models MUST fail and roll back auth.json!
      await mgr.handleStart({
        attempt_id: "auth_oc_wrong_models",
        driver_kind: "opencode",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "openrouter",
        api_key: "sk-or-bad",
      });
      assert.equal(events[events.length - 1]?.error_code, "verification_failed");
      const afterRollback = JSON.parse(await fs.readFile(authPath, "utf8")) as Record<string, unknown>;
      assert.equal(afterRollback.openrouter, undefined);
      assert.deepEqual(afterRollback.openai, { type: "api", key: "sk-terminal-openai" });

      // 2. Omitting upstream_id on sign_out rejected (no wildcard delete-all)
      await mgr.handleStart({
        attempt_id: "auth_oc_rm_wild",
        driver_kind: "opencode",
        instance_key: "default",
        method: "sign_out",
      });
      assert.equal(events[events.length - 1]?.error_code, "invalid_input");

      // 3. Removing terminal-created openai entry refused as unmanaged
      await mgr.handleStart({
        attempt_id: "auth_oc_rm_ext",
        driver_kind: "opencode",
        instance_key: "default",
        method: "sign_out",
        upstream_id: "openai",
      });
      assert.equal(events[events.length - 1]?.error_code, "unsupported");

      // 4. Adding openrouter when probe returns openrouter/* models succeeds & can later be removed
      probeModels = ["openai/gpt-4o", "openrouter/anthropic/claude-sonnet-4"];
      await mgr.handleStart({
        attempt_id: "auth_oc_add_ok",
        driver_kind: "opencode",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "openrouter",
        api_key: "sk-or-good",
      });
      assert.equal(events[events.length - 1]?.state, "succeeded");

      await mgr.handleStart({
        attempt_id: "auth_oc_rm_owned",
        driver_kind: "opencode",
        instance_key: "default",
        method: "sign_out",
        upstream_id: "openrouter",
      });
      assert.equal(events[events.length - 1]?.state, "succeeded");
      const afterRm = JSON.parse(await fs.readFile(authPath, "utf8")) as Record<string, unknown>;
      assert.equal(afterRm.openrouter, undefined);
      assert.deepEqual(afterRm.openai, { type: "api", key: "sk-terminal-openai" });

      // 5. Corrupt auth.json is NEVER overwritten (P1-7)
      await atomicWriteFile0600(authPath, "{not valid json");
      await mgr.handleStart({
        attempt_id: "auth_oc_corrupt",
        driver_kind: "opencode",
        instance_key: "default",
        method: "upstream_api_key",
        upstream_id: "openrouter",
        api_key: "sk-or-good",
      });
      assert.equal(events[events.length - 1]?.error_code, "internal");
      assert.equal(await fs.readFile(authPath, "utf8"), "{not valid json");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not claim untouched pre-existing external Codex auth.json on keyring login (Round-2 P1-1)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-codex-untouched-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      await atomicWriteFile0600(authPath, `{"token":"external-untouched"}\n`);
      const child = new FakeChild();
      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeDriver("codex", {
        driverKind: "codex",
        binaryPath: "codex",
        childEnv: {},
        workspaceRoot: tmpDir,
        codexHome: tmpDir,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => {
          // CLI succeeds (e.g. keyring) WITHOUT touching auth.json on disk
          setImmediate(() => child.finish(0));
          return child as unknown as ChildProcess;
        },
      });

      await mgr.handleStart({
        attempt_id: "auth_codex_keyring",
        driver_kind: "codex",
        instance_key: "default",
        method: "api_key",
        api_key: "sk-keyring",
      });
      assert.equal(events[events.length - 1]?.state, "succeeded");

      // Sign-out must STILL refuse because Bettermost did not create or modify auth.json
      await mgr.handleStart({
        attempt_id: "auth_codex_signout_refused",
        driver_kind: "codex",
        instance_key: "default",
        method: "sign_out",
      });
      assert.equal(events[events.length - 1]?.error_code, "unsupported");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rolls back Claude key when canceled during post-write probe (Round-2 P1-2/P1-5)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-claude-cancel-"));
    try {
      const keyPath = path.join(tmpDir, CLAUDE_MANAGED_API_KEY_FILENAME);
      await atomicWriteFile0600(keyPath, "sk-ant-original\n");

      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeDriver("claude", {
        driverKind: "claude",
        binaryPath: "claude",
        childEnv: {},
        workspaceRoot: tmpDir,
        claudeConfigDir: tmpDir,
      });

      let resolveProbe!: () => void;
      const probeGate = new Promise<void>((r) => {
        resolveProbe = r;
      });
      let probeStarted!: () => void;
      const onProbeStarted = new Promise<void>((r) => {
        probeStarted = r;
      });

      let firstProbe = true;
      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "claude" ? driver : undefined),
        probeAndPublish: async () => {
          if (firstProbe) {
            firstProbe = false;
            probeStarted();
            await probeGate;
          }
          return [makeInventoryProvider("claude", "authenticated")];
        },
        emitProgress: (evt) => events.push(evt),
        verifyClaudeApiKeyImpl: async () => ({ ok: true, status: "verified" }),
      });

      const startPromise = mgr.handleStart({
        attempt_id: "auth_claude_cancel_midprobe",
        driver_kind: "claude",
        instance_key: "default",
        method: "api_key",
        api_key: "sk-ant-candidate-canceled",
      });

      await onProbeStarted;
      mgr.handleCancel({ attempt_id: "auth_claude_cancel_midprobe" });
      resolveProbe();
      await startPromise;

      assert.equal(events.some((e) => e.state === "canceled"), true);
      assert.equal((await fs.readFile(keyPath, "utf8")).trim(), "sk-ant-original");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("holds provider lock until canceled child process actually exits (Round-2 P1-5)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-child-lock-"));
    try {
      // Child that does NOT exit synchronously on SIGTERM
      class SlowExitChild extends FakeChild {
        override kill(signal?: NodeJS.Signals): boolean {
          this.killed = true;
          this.signalCode = signal ?? "SIGTERM";
          // Delay actual OS exit until test triggers finish()
          return true;
        }
      }
      const slowChild = new SlowExitChild();
      const secondChild = new FakeChild();
      let spawnCount = 0;
      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeDriver("codex", {
        driverKind: "codex",
        binaryPath: "codex",
        childEnv: {},
        workspaceRoot: tmpDir,
        codexHome: tmpDir,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => {
          spawnCount++;
          return (spawnCount === 1 ? slowChild : secondChild) as unknown as ChildProcess;
        },
      });

      await mgr.handleStart({
        attempt_id: "auth_dev_slow",
        driver_kind: "codex",
        instance_key: "default",
        method: "device_code",
      });
      mgr.handleCancel({ attempt_id: "auth_dev_slow" });
      assert.equal(slowChild.killed, true);

      // While first child has not exited yet, starting another Codex login MUST return busy
      await mgr.handleStart({
        attempt_id: "auth_dev_race",
        driver_kind: "codex",
        instance_key: "default",
        method: "device_code",
      });
      assert.equal(events[events.length - 1]?.error_code, "busy");
      assert.equal(spawnCount, 1);

      // Once first child exits, lock releases and a new login succeeds
      slowChild.finish(143);
      await mgr.handleStart({
        attempt_id: "auth_dev_after_exit",
        driver_kind: "codex",
        instance_key: "default",
        method: "device_code",
      });
      assert.equal(spawnCount, 2);
      mgr.handleCancel({ attempt_id: "auth_dev_after_exit" });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits verification_failed on negative probe after Codex callback delivery (Round-2 P2)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-cb-neg-"));
    try {
      const child = new FakeChild();
      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeDriver("codex", {
        driverKind: "codex",
        binaryPath: "codex",
        childEnv: {},
        workspaceRoot: tmpDir,
        codexHome: tmpDir,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "unauthenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => child as unknown as ChildProcess,
        deliverCallbackImpl: async () => {
          setImmediate(() => child.finish(0));
          return 200;
        },
      });

      await mgr.handleStart({
        attempt_id: "auth_cb_neg",
        driver_kind: "codex",
        instance_key: "default",
        method: "browser_callback",
      });
      child.stdout.write(SAMPLE_CALLBACK_OUTPUT);
      await new Promise((r) => setImmediate(r));

      await mgr.handleSubmit({
        attempt_id: "auth_cb_neg",
        callback_url:
          "http://localhost:1455/auth/callback?code=real_code&state=lKJj_GfxOnY5XlAtWWQOoxXPmcXQ2b_Xj_7csQamngY",
      });

      assert.equal(events[events.length - 1]?.state, "failed");
      assert.equal(events[events.length - 1]?.error_code, "verification_failed");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("waits for timed-out Codex API-key CLI exit BEFORE restoring previous auth.json (Round-3 P1-1)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-codex-timeout-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      await atomicWriteFile0600(authPath, `{"token":"original-good"}\n`);

      let lateWriteCompleted = false;
      class DelayedWriteOnKillChild extends FakeChild {
        override kill(signal?: NodeJS.Signals): boolean {
          this.killed = true;
          this.signalCode = signal ?? "SIGTERM";
          // Simulate CLI flushing a partial/new auth.json right before terminating after SIGTERM
          setTimeout(async () => {
            await atomicWriteFile0600(authPath, `{"token":"late-corrupted-write"}\n`);
            lateWriteCompleted = true;
            this.finish(143);
          }, 40);
          return true;
        }
      }

      const slowChild = new DelayedWriteOnKillChild();
      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeDriver("codex", {
        driverKind: "codex",
        binaryPath: "codex",
        childEnv: {},
        workspaceRoot: tmpDir,
        codexHome: tmpDir,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => slowChild as unknown as ChildProcess,
        oneshotTimeoutMs: 60,
      });

      await mgr.handleStart({
        attempt_id: "auth_codex_timeout_rollback",
        driver_kind: "codex",
        instance_key: "default",
        method: "api_key",
        api_key: "sk-timed-out",
      });

      // Prove the delayed write + child exit finished BEFORE rollback completed and handleStart returned!
      assert.equal(slowChild.killed, true);
      assert.equal(lateWriteCompleted, true);
      assert.equal(slowChild.exitCode, 143);
      assert.equal((await fs.readFile(authPath, "utf8")).trim(), `{"token":"original-good"}`);
      assert.equal(events[events.length - 1]?.state, "failed");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("never claims pre-existing external Codex auth.json even if refreshed externally during login (Round-3 P1-2)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-codex-ext-refresh-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      await atomicWriteFile0600(authPath, `{"token":"external-v1"}\n`);

      const child = new FakeChild();
      const events: RunnerProviderAuthProgressPayload[] = [];
      const driver = makeFakeDriver("codex", {
        driverKind: "codex",
        binaryPath: "codex",
        childEnv: {},
        workspaceRoot: tmpDir,
        codexHome: tmpDir,
      });

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "codex" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("codex", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => {
          setImmediate(async () => {
            // Simulate external refresh mutating pre-existing external auth.json while login runs
            await atomicWriteFile0600(authPath, `{"token":"external-v2-refreshed"}\n`);
            child.finish(0);
          });
          return child as unknown as ChildProcess;
        },
      });

      await mgr.handleStart({
        attempt_id: "auth_codex_ext_refresh",
        driver_kind: "codex",
        instance_key: "default",
        method: "api_key",
        api_key: "sk-attempt",
      });
      assert.equal(events[events.length - 1]?.state, "succeeded");

      // Bettermost MUST NOT claim ownership over a pre-existing external auth.json
      await mgr.handleStart({
        attempt_id: "auth_codex_ext_signout_refused",
        driver_kind: "codex",
        instance_key: "default",
        method: "sign_out",
      });
      assert.equal(events[events.length - 1]?.error_code, "unsupported");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles Antigravity browser_callback with invalid paste rejection and valid code completion", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-agy-cb-"));
    try {
      const child = new FakeChild();
      const events: RunnerProviderAuthProgressPayload[] = [];
      let refreshed = false;
      const driver = makeFakeDriver(
        "antigravity",
        {
          driverKind: "antigravity",
          binaryPath: "agy",
          childEnv: {},
          workspaceRoot: tmpDir,
          geminiHome: tmpDir,
        },
        () => {
          refreshed = true;
        },
      );

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("antigravity", "authenticated")],
        emitProgress: (evt) => events.push(evt),
        spawnImpl: () => child as unknown as ChildProcess,
      });

      await mgr.handleStart({
        attempt_id: "auth_agy_cb_1",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "browser_callback",
      });

      child.stdout.write(
        "Open this link in a browser to log in with Google:\n\n" +
          "  https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=state_xyz\n\n" +
          "Then paste the authorization code, or the full URL of the page you land on, and press Enter:\n",
      );
      await new Promise((r) => setImmediate(r));

      assert.equal(events[events.length - 1]?.state, "awaiting_callback");
      assert.equal(
        events[events.length - 1]?.callback_prefix,
        "https://antigravity.google/oauth-callback",
      );

      // Invalid paste leaves stdin untouched and attempt awaiting_callback
      await mgr.handleSubmit({
        attempt_id: "auth_agy_cb_1",
        callback_url: "a\nb",
      });
      assert.equal(child.writtenStdin, "");
      assert.equal(events[events.length - 1]?.state, "awaiting_callback");
      assert.equal(events[events.length - 1]?.error_code, "invalid_callback");

      // Valid callback URL writes to stdin and finishes on exit 0
      child.stdin.once("data", () => {
        setImmediate(() => child.finish(0));
      });
      await mgr.handleSubmit({
        attempt_id: "auth_agy_cb_1",
        callback_url: "https://antigravity.google/oauth-callback?state=state_xyz&code=4/0Ab-x_y.z",
      });

      assert.equal(
        child.writtenStdin,
        "https://antigravity.google/oauth-callback?state=state_xyz&code=4/0Ab-x_y.z\n",
      );
      assert.equal(refreshed, true);
      assert.equal(events[events.length - 1]?.state, "succeeded");
      const saved = JSON.parse(
        await fs.readFile(path.join(tmpDir, ".bettermost-auth.json"), "utf8"),
      ) as { method?: string };
      assert.equal(saved.method, "oauth-personal");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps Antigravity auth gate held on abortAllOnDisconnect until child actually exits", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auth-agy-disc-"));
    try {
      class SlowExitChild extends FakeChild {
        override kill(signal?: NodeJS.Signals): boolean {
          this.killed = true;
          this.signalCode = signal ?? "SIGTERM";
          return true;
        }
      }
      const slowChild = new SlowExitChild();
      let gateReleased = false;
      const driver: HarnessDriver = {
        ...makeFakeDriver("antigravity", {
          driverKind: "antigravity",
          binaryPath: "agy",
          childEnv: {},
          workspaceRoot: tmpDir,
          geminiHome: tmpDir,
        }),
        beginAuthExclusive: () => () => {
          gateReleased = true;
        },
      };

      const mgr = new ProviderAuthManager({
        getDriver: (k) => (k === "antigravity" ? driver : undefined),
        probeAndPublish: async () => [makeInventoryProvider("antigravity", "unauthenticated")],
        emitProgress: () => {},
        spawnImpl: () => slowChild as unknown as ChildProcess,
      });

      await mgr.handleStart({
        attempt_id: "auth_agy_disc_1",
        driver_kind: "antigravity",
        instance_key: "default",
        method: "browser_callback",
      });

      mgr.abortAllOnDisconnect();
      assert.equal(slowChild.killed, true);
      assert.equal(gateReleased, false);

      slowChild.finish(143);
      assert.equal(gateReleased, true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
