import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TERMINAL_RUN_EVENT_KINDS as TERMINAL } from "../../src/protocol/types.js";
import { MOCK_CODEX, makeTmpDir, writeFakeBin } from "./helpers/fakeBin.js";
import { startRunner, type RunnerProcess } from "./helpers/runnerProcess.js";
import { startTestServer, type TestServer } from "./helpers/testServer.js";

// Must match [SCENARIO:SLOW_STREAM] in test/fixtures/mockCodexAppServer.mjs.
const SLOW_STREAM_TEXT = Array.from({ length: 20 }, (_, i) => `t${i} `).join("");

describe.skipIf(process.platform === "win32")("e2e: runner transport", { timeout: 30_000 }, () => {
  let tmp: { dir: string; cleanup: () => Promise<void> };
  let server: TestServer;
  let runner: RunnerProcess | undefined;

  beforeEach(async () => {
    tmp = await makeTmpDir("bm-e2e-ws-");
    server = await startTestServer({ autoAck: false });
  });

  afterEach(async () => {
    await runner?.kill("SIGKILL");
    runner = undefined;
    await server.close();
    await tmp.cleanup();
  });

  it("transport: dropping the socket mid-turn loses and duplicates nothing", async () => {
    const codex = await writeFakeBin(tmp.dir, "codex", MOCK_CODEX, {
      MOCK_CODEX_STATE_FILE: path.join(tmp.dir, "codex-state.json"),
    });
    runner = await startRunner({ serverUrl: server.url, baseDir: tmp.dir, env: { CODEX_BINARY_PATH: codex } });
    server.setDiagnostics(() => runner?.stderr() ?? "");
    await server.waitForHello();

    server.startTurn({
      run_id: "run_w1",
      thread_id: "th_w",
      driver_kind: "codex",
      prompt: "[SCENARIO:SLOW_STREAM] stream",
    });
    await server.waitFor((e) => e.run_id === "run_w1" && e.kind === "text.delta");
    server.ackAll("run_w1");
    const ackedAtDrop = Math.max(...server.runEvents("run_w1").map((e) => e.seq ?? 0));
    server.dropConnection();
    server.autoAck = true;

    await server.waitForHello(2);
    await server.waitFor((e) => e.run_id === "run_w1" && TERMINAL.has(e.kind));

    const events = server.runEvents("run_w1");
    // Within one connection a seq never repeats; across the reconnect only unacked frames may.
    for (const connection of [1, 2]) {
      const onConn = events.filter((e) => e.connection === connection).map((e) => e.seq);
      expect(new Set(onConn).size, `duplicate seq on connection ${connection}`).toBe(onConn.length);
    }
    const bySeq = new Map<number, (typeof events)[number]>();
    for (const e of events) if (e.seq !== undefined && !bySeq.has(e.seq)) bySeq.set(e.seq, e);
    const seqs = [...bySeq.keys()].sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));

    // The drop really happened mid-stream: part of the text arrived on the new connection.
    expect(events.some((e) => e.connection === 2 && e.payload.kind === "text.delta")).toBe(true);
    const afterReconnect = events.filter((e) => e.connection === 2).map((e) => e.seq);
    expect(afterReconnect.every((s) => s !== undefined && s > ackedAtDrop)).toBe(true);

    const ordered = seqs.map((s) => bySeq.get(s)!.payload);
    expect(ordered.filter((p) => TERMINAL.has(p.kind)).map((p) => p.kind)).toEqual(["run.completed"]);
    const text = ordered
      .filter((p) => p.kind === "text.delta")
      .map((p) => String(p.data.delta ?? p.data.text ?? ""))
      .join("");
    expect(text).toBe(SLOW_STREAM_TEXT);
    expect(server.connections).toBe(2);
  });
});
