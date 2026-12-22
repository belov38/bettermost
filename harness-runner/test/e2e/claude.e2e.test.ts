import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { E2E_FIXTURES, makeTmpDir, readJsonl, writeFakeBin } from "./helpers/fakeBin.js";
import { startRunner, type RunnerProcess } from "./helpers/runnerProcess.js";
import { startTestServer, type TestServer } from "./helpers/testServer.js";

const FAKE_CLAUDE = path.join(E2E_FIXTURES, "fakeClaude.mjs");

interface FakeClaudeLogLine {
  readonly pid: number;
  readonly event: "start" | "exit";
  readonly t: number;
  readonly turn?: boolean;
}

describe.skipIf(process.platform === "win32")("e2e: claude through the real runner", { timeout: 30_000 }, () => {
  let tmp: { dir: string; cleanup: () => Promise<void> };
  let server: TestServer;
  let runner: RunnerProcess | undefined;
  let logPath: string;

  beforeEach(async () => {
    tmp = await makeTmpDir("bm-e2e-claude-");
    server = await startTestServer();
    logPath = path.join(tmp.dir, "fake-claude.log");
  });

  afterEach(async () => {
    await runner?.kill("SIGKILL");
    runner = undefined;
    await server.close();
    await tmp.cleanup();
  });

  async function launch(env: Record<string, string> = {}): Promise<RunnerProcess> {
    const claude = await writeFakeBin(tmp.dir, "claude", FAKE_CLAUDE, {
      FAKE_CLAUDE_LOG: logPath,
      ...env,
    });
    runner = await startRunner({
      serverUrl: server.url,
      baseDir: tmp.dir,
      env: { CLAUDE_BIN: claude, ANTHROPIC_API_KEY: "sk-ant-e2e-fake" },
    });
    server.setDiagnostics(() => runner?.stderr() ?? "");
    return runner;
  }

  it("claude: a turn runs end to end through the real runner", async () => {
    await launch();
    await server.waitForHello();

    server.startTurn({ run_id: "run_k0", thread_id: "th_k0", driver_kind: "claude", prompt: "hello" });
    const done = await server.waitFor(
      (e) => e.run_id === "run_k0" && (e.kind === "run.completed" || e.kind === "run.failed"),
    );
    expect(done.kind).toBe("run.completed");
    expect(server.runEvents("run_k0")[0]?.payload.kind).toBe("run.started");
  });

  it("claude: a resumed turn waits for the previous CLI of the session to exit", async () => {
    await launch({ FAKE_CLAUDE_EXIT_DELAY_MS: "800" });
    await server.waitForHello();

    server.startTurn({ run_id: "run_k1", thread_id: "th_k", driver_kind: "claude", prompt: "first" });
    const first = await server.waitFor((e) => e.run_id === "run_k1" && e.kind === "run.completed");
    expect(first.native_thread_id).toBeDefined();

    server.startTurn({
      run_id: "run_k2",
      thread_id: "th_k",
      driver_kind: "claude",
      prompt: "second",
      native_thread_id: first.native_thread_id!,
    });
    await server.waitFor((e) => e.run_id === "run_k2" && e.kind === "run.completed");

    const log = await readJsonl<FakeClaudeLogLine>(logPath);
    const turnStarts = log.filter((l) => l.event === "start" && l.turn);
    expect(turnStarts.length).toBeGreaterThanOrEqual(2);
    const [firstStart, secondStart] = turnStarts.slice(-2);
    const firstExit = log.find((l) => l.event === "exit" && l.pid === firstStart!.pid);
    expect(firstExit, JSON.stringify(log)).toBeDefined();
    expect(secondStart!.t).toBeGreaterThanOrEqual(firstExit!.t);
  });
});
