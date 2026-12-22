import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TERMINAL_RUN_EVENT_KINDS as TERMINAL } from "../../src/protocol/types.js";
import { MOCK_CODEX, isAlive, makeTmpDir, writeFakeBin } from "./helpers/fakeBin.js";
import { startRunner, type RunnerProcess } from "./helpers/runnerProcess.js";
import { startTestServer, type TestServer } from "./helpers/testServer.js";

async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

describe.skipIf(process.platform === "win32")("e2e: runner restart", { timeout: 30_000 }, () => {
  let tmp: { dir: string; cleanup: () => Promise<void> };
  let server: TestServer;
  const runners: RunnerProcess[] = [];

  beforeEach(async () => {
    tmp = await makeTmpDir("bm-e2e-restart-");
    server = await startTestServer();
  });

  afterEach(async () => {
    for (const r of runners.splice(0)) await r.kill("SIGKILL");
    await server.close();
    await tmp.cleanup();
  });

  it("restart: a runner killed mid-turn comes back clean and resumes the thread", async () => {
    const pidLog = path.join(tmp.dir, "codex-pids.log");
    const codex = await writeFakeBin(tmp.dir, "codex", MOCK_CODEX, {
      MOCK_CODEX_STATE_FILE: path.join(tmp.dir, "codex-state.json"),
      MOCK_CODEX_PID_LOG: pidLog,
    });
    const launch = async (stateDir?: string) => {
      const r = await startRunner({
        serverUrl: server.url,
        baseDir: tmp.dir,
        ...(stateDir ? { stateDir } : {}),
        env: { CODEX_BINARY_PATH: codex },
      });
      runners.push(r);
      server.setDiagnostics(() => r.stderr());
      return r;
    };

    const first = await launch();
    await server.waitForHello();
    server.startTurn({ run_id: "run_r1", thread_id: "th_r", driver_kind: "codex", prompt: "[SCENARIO:HOLD] wait" });
    const started = await server.waitFor((e) => e.run_id === "run_r1" && e.kind === "run.started");
    expect(started.native_thread_id).toBeDefined();
    // Give a mis-scripted turn the chance to finish before the kill, so the check below means something.
    await new Promise((r) => setTimeout(r, 200));
    expect(server.runEvents("run_r1").some((e) => TERMINAL.has(e.payload.kind))).toBe(false);

    await first.kill("SIGKILL");
    const pids = (await fs.readFile(pidLog, "utf8")).split("\n").filter(Boolean).map(Number);
    expect(pids.length).toBeGreaterThan(0);
    const allGone = await waitUntil(() => pids.every((pid) => !isAlive(pid)), 5_000);
    expect(allGone, `provider processes still alive: ${pids.filter(isAlive).join(",")}`).toBe(true);

    await launch(first.stateDir);
    const hello = await server.waitForHello(2);
    expect((hello.active_runs ?? []).some((r) => r.run_id === "run_r1")).toBe(false);

    server.startTurn({
      run_id: "run_r2",
      thread_id: "th_r",
      driver_kind: "codex",
      prompt: "are you back?",
      native_thread_id: started.native_thread_id!,
    });
    const done = await server.waitFor((e) => e.run_id === "run_r2" && TERMINAL.has(e.kind));
    expect(done.kind, JSON.stringify(done.data)).toBe("run.completed");
    expect(done.native_thread_id).toBe(started.native_thread_id);
  });
});
