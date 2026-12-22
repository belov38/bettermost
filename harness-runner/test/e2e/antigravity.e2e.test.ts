import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AGY_FIXTURES, E2E_FIXTURES, FAKE_AGY, makeTmpDir, writeFakeBin } from "./helpers/fakeBin.js";
import { startRunner, type RunnerProcess } from "./helpers/runnerProcess.js";
import { startTestServer, type TestServer } from "./helpers/testServer.js";
import { TERMINAL_RUN_EVENT_KINDS as TERMINAL } from "../../src/protocol/types.js";

describe.skipIf(process.platform === "win32")("e2e: antigravity through the real runner", { timeout: 30_000 }, () => {
  let tmp: { dir: string; cleanup: () => Promise<void> };
  let server: TestServer;
  let runner: RunnerProcess | undefined;

  beforeEach(async () => {
    tmp = await makeTmpDir("bm-e2e-agy-");
    server = await startTestServer();
  });

  afterEach(async () => {
    await runner?.kill("SIGKILL");
    runner = undefined;
    await server.close();
    await tmp.cleanup();
  });

  async function launch(script: string): Promise<RunnerProcess> {
    const agy = await writeFakeBin(tmp.dir, "agy", FAKE_AGY, {
      FAKE_AGY_INIT: path.join(AGY_FIXTURES, "initialize.json"),
      FAKE_AGY_RESPONSES: path.join(E2E_FIXTURES, "agy-session-new.json"),
      FAKE_AGY_SCRIPT: script,
      // A fresh session may be a fresh agent process; keep the script position across them.
      FAKE_AGY_CURSOR_FILE: path.join(tmp.dir, "agy-cursor"),
    });
    runner = await startRunner({ serverUrl: server.url, baseDir: tmp.dir, env: { ANTIGRAVITY_BIN: agy } });
    server.setDiagnostics(() => runner?.stderr() ?? "");
    return runner;
  }

  it("antigravity: invalid media breaks the session and the next turn starts fresh", async () => {
    await launch(path.join(E2E_FIXTURES, "agy-invalid-media.jsonl"));
    await server.waitForHello();

    server.startTurn({ run_id: "run_g1", thread_id: "th_g", driver_kind: "antigravity", prompt: "look" });
    const failed = await server.waitFor((e) => e.run_id === "run_g1" && TERMINAL.has(e.kind));
    expect(failed.kind).toBe("run.failed");
    expect(failed.data.error_code).toBe("antigravity_invalid_media");
    const started1 = server.runEvents("run_g1").find((e) => e.payload.kind === "run.started")!.payload;

    server.startTurn({
      run_id: "run_g2",
      thread_id: "th_g",
      driver_kind: "antigravity",
      prompt: "again",
      ...(started1.native_thread_id ? { native_thread_id: started1.native_thread_id } : {}),
    });
    const started2 = await server.waitFor((e) => e.run_id === "run_g2" && e.kind === "run.started");
    expect(started2.data.session_lost).toBe(true);
    const done = await server.waitFor((e) => e.run_id === "run_g2" && TERMINAL.has(e.kind));
    expect(done.kind, JSON.stringify(done.data)).toBe("run.completed");
  });
});
