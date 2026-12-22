import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOCK_CODEX, makeTmpDir, writeFakeBin } from "./helpers/fakeBin.js";
import { startRunner, type RunnerProcess } from "./helpers/runnerProcess.js";
import { TERMINAL_RUN_EVENT_KINDS as TERMINAL } from "../../src/protocol/types.js";
import { startTestServer, type TestServer } from "./helpers/testServer.js";

describe.skipIf(process.platform === "win32")("e2e: codex through the real runner", { timeout: 30_000 }, () => {
  let tmp: { dir: string; cleanup: () => Promise<void> };
  let server: TestServer;
  let runner: RunnerProcess | undefined;

  beforeEach(async () => {
    tmp = await makeTmpDir("bm-e2e-codex-");
    server = await startTestServer();
  });

  afterEach(async () => {
    await runner?.kill("SIGKILL");
    runner = undefined;
    await server.close();
    await tmp.cleanup();
  });

  async function launch(): Promise<RunnerProcess> {
    const codex = await writeFakeBin(tmp.dir, "codex", MOCK_CODEX);
    runner = await startRunner({
      serverUrl: server.url,
      baseDir: tmp.dir,
      env: {
        CODEX_BINARY_PATH: codex,
        MOCK_CODEX_STATE_FILE: path.join(tmp.dir, "codex-state.json"),
      },
    });
    server.setDiagnostics(() => runner?.stderr() ?? "");
    return runner;
  }

  it("codex: a turn runs end to end through the real runner", async () => {
    await launch();
    const hello = await server.waitForHello();
    expect(hello.providers.find((p) => p.driver_kind === "codex")?.status).toBe("ready");

    server.startTurn({ run_id: "run_1", thread_id: "th_1", driver_kind: "codex", prompt: "hello" });
    await server.waitFor((e) => e.run_id === "run_1" && e.kind === "run.completed");

    const kinds = server.runEvents("run_1").map((e) => e.payload.kind);
    expect(kinds[0]).toBe("run.started");
    expect(kinds.filter((k) => k === "run.completed")).toHaveLength(1);
  });
  it("codex: provider crash mid-turn fails the run and the next turn on the thread recovers", async () => {
    await launch();
    await server.waitForHello();

    server.startTurn({
      run_id: "run_c1",
      thread_id: "th_c",
      driver_kind: "codex",
      prompt: "[SCENARIO:CRASH_MID_TURN] go",
    });
    const started = await server.waitFor((e) => e.run_id === "run_c1" && e.kind === "run.started");
    await server.waitFor((e) => e.run_id === "run_c1" && TERMINAL.has(e.kind));
    const terminals = server.runEvents("run_c1").filter((e) => TERMINAL.has(e.payload.kind));
    expect(terminals.map((e) => e.payload.kind)).toEqual(["run.failed"]);

    server.startTurn({
      run_id: "run_c2",
      thread_id: "th_c",
      driver_kind: "codex",
      prompt: "still there?",
      ...(started.native_thread_id ? { native_thread_id: started.native_thread_id } : {}),
    });
    await server.waitFor((e) => e.run_id === "run_c2" && e.kind === "run.completed");
  });

  it("codex: rejected audio is reported as session_lost and a fresh session works", async () => {
    await launch();
    await server.waitForHello();

    server.startTurn({
      run_id: "run_a1",
      thread_id: "th_a",
      driver_kind: "codex",
      prompt: "[SCENARIO:AUDIO_TOO_LONG] listen",
    });
    const started1 = await server.waitFor((e) => e.run_id === "run_a1" && e.kind === "run.started");
    const failed = await server.waitFor((e) => e.run_id === "run_a1" && TERMINAL.has(e.kind));
    expect(failed.kind).toBe("run.failed");
    expect(failed.data.error_code).toBe("session_lost");

    // The server clears the native thread id on session_lost, so the next turn starts fresh.
    server.startTurn({ run_id: "run_a2", thread_id: "th_a", driver_kind: "codex", prompt: "again" });
    const started2 = await server.waitFor((e) => e.run_id === "run_a2" && e.kind === "run.started");
    await server.waitFor((e) => e.run_id === "run_a2" && e.kind === "run.completed");
    expect(started2.native_thread_id).toBeDefined();
    expect(started2.native_thread_id).not.toBe(started1.native_thread_id);
  });
});
