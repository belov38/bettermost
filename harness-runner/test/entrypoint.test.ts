import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { isDirectExecution } from "../src/index.js";

const DIST_ENTRY = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const MOCK_CODEX_SCRIPT = fileURLToPath(
  new URL("./fixtures/mockCodexAppServer.mjs", import.meta.url),
);

describe("entrypoint symlink execution & graceful SIGTERM shutdown", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("isDirectExecution resolves symlinks before comparing argv[1] and import.meta.url", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-entry-link-"));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const realTarget = path.join(tmpDir, "target.js");
    const symlinkPath = path.join(tmpDir, "runner-bin");
    await fs.writeFile(realTarget, "// entry\n", "utf8");
    await fs.symlink(realTarget, symlinkPath);

    const realUrl = pathToFileURL(await fs.realpath(realTarget)).href;
    expect(isDirectExecution(symlinkPath, realUrl)).toBe(true);
    expect(isDirectExecution(path.join(tmpDir, "other.js"), realUrl)).toBe(false);
  });

  it("launches main() when invoked via symlink, sends runner.hello, scrubs runner token from stderr, and exits 0 on SIGTERM", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-entry-e2e-"));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    // Ensure dist/index.js exists (skip assertion only if build wasn't run yet)
    await fs.access(DIST_ENTRY);

    const symlinkBin = path.join(tmpDir, "bettermost-runner");
    await fs.symlink(DIST_ENTRY, symlinkBin);

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
    const addr = wss.address();
    if (!addr || typeof addr === "string") throw new Error("Unexpected WS addr");

    let helloReceived!: (payload: {
      auth: string | undefined;
      envHeader: string | undefined;
      frame: Record<string, unknown>;
    }) => void;
    const helloPromise = new Promise<{
      auth: string | undefined;
      envHeader: string | undefined;
      frame: Record<string, unknown>;
    }>((resolve) => {
      helloReceived = resolve;
    });

    wss.on("connection", (ws, req) => {
      ws.once("message", (data) => {
        const frame = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        helloReceived({
          auth: req.headers.authorization,
          envHeader: req.headers["x-bettermost-environment-id"] as string | undefined,
          frame,
        });
        ws.send(
          JSON.stringify({
            id: "ack_1",
            type: "server.ack",
            ts: Date.now(),
            payload: { ref_id: frame.id, acked_runs: [] },
          }),
        );
      });
    });

    const secretToken = "super_opaque_runner_token_987654321";
    const child = spawn(process.execPath, [symlinkBin], {
      env: {
        ...process.env,
        BETTERMOST_URL: `ws://127.0.0.1:${addr.port}/api/v4/harness/runner/ws`,
        BETTERMOST_RUNNER_TOKEN: secretToken,
        BM_ENV_ID: "env_symlink_test",
        BM_POD_NAME: "pod-symlink-0",
        BETTERMOST_WORKSPACE_ROOT: path.join(tmpDir, "ws"),
        HARNESS_STATE_DIR: path.join(tmpDir, "state"),
        CODEX_BINARY_PATH: process.execPath,
        CODEX_LAUNCH_ARGS: "",
        CLAUDE_BIN: "/nonexistent/claude-bin",
        OPENCODE_BIN: "/nonexistent/opencode-bin",
        ANTIGRAVITY_BIN: "/nonexistent/antigravity-bin",
        // Override binaries so probe returns unavailable quickly without spawning real CLIs
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Use a fast-failing binary path or mock wrapper? Actually MOCK_CODEX_SCRIPT isn't a binary directly;
    // process.execPath with `app-server` exits immediately with code 9, making probe return unavailable quickly!
    void MOCK_CODEX_SCRIPT;

    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    cleanups.push(async () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    });

    const hello = await helloPromise;
    expect(hello.auth).toBe(`Bearer ${secretToken}`);
    expect(hello.envHeader).toBe("env_symlink_test");
    expect(hello.frame.type).toBe("runner.hello");
    const helloPayload = hello.frame.payload as {
      providers?: Array<{ driver_kind: string; status: string }>;
    };
    const driverKinds = (helloPayload.providers ?? []).map((p) => p.driver_kind).sort();
    expect(driverKinds).toEqual(["antigravity", "claude", "codex", "opencode"]);

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    child.kill("SIGTERM");
    const exit = await exitPromise;
    expect(exit.code).toBe(0);
    expect(stderr).not.toContain(secretToken);
  });
});
