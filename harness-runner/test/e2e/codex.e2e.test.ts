import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MOCK_CODEX, makeTmpDir, writeFakeBin } from "./helpers/fakeBin.js";
import { startRunner, type RunnerProcess } from "./helpers/runnerProcess.js";
import { startTestServer, type TestServer } from "./helpers/testServer.js";

describe.skipIf(process.platform === "win32")("e2e: codex through the real runner", () => {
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
});
