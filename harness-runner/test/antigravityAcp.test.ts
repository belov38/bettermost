import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ClientApp } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";

import { ProcessLedger } from "../src/core/processLedger.js";
import { openAgyConnection } from "../src/drivers/antigravity/acpConnection.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures", "antigravity");
const fakeAgy = path.join(here, "helpers", "fakeAgy.mjs");

function open(extraEnv: Record<string, string>, onStderr?: (l: string) => void) {
  return openAgyConnection({
    executable: fakeAgy,
    geminiHome: "/unused",
    cwd: here,
    env: { ...process.env, FAKE_AGY_INIT: path.join(fixtures, "initialize.json"), ...extraEnv },
    client: new ClientApp(),
    ...(onStderr ? { onStderr } : {}),
  });
}

describe("openAgyConnection", () => {
  it("initializes against the recorded agent and routes stderr away from JSON-RPC", async () => {
    const stderr: string[] = [];
    const handle = await open({ FAKE_AGY_STDERR: "boom: not json" }, (l) => stderr.push(l));
    try {
      expect(handle.initialize.agentInfo?.version).toBe("1.5.25");
      expect(stderr).toContain("boom: not json");
    } finally {
      await handle.close();
    }
  });

  it("close() is idempotent and ends the process", async () => {
    const handle = await open({});
    await handle.close();
    await handle.close();
  });

  it("rejects when the agent exits before initialize", async () => {
    await expect(open({ FAKE_AGY_INIT: path.join(fixtures, "session-new.json"), FAKE_AGY_EXIT_AFTER_MS: "50" })).rejects.toThrow();
  });

  it("ignores non-JSON stdout prelude lines without sending JSON-RPC parse errors to agy", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-prelude-"));
    const logPath = path.join(tmpDir, "messages.jsonl");
    const handle = await open({
      FAKE_AGY_STDOUT_PRELUDE: "Antigravity CLI booting...\n[info] ready\n",
      FAKE_AGY_LOG: logPath,
    });
    try {
      expect(handle.initialize.agentInfo?.version).toBe("1.5.25");
      const received = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { error?: { code?: number }; method?: string });
      expect(received.some((m) => m.error?.code === -32700)).toBe(false);
    } finally {
      await handle.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("registers with a ProcessLedger and replays a scripted turn", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ledger-"));
    const processLedger = await ProcessLedger.create({ stateDir });
    let updates = 0;
    const client = new ClientApp().onNotification("session/update", () => {
      updates += 1;
    });
    const handle = await openAgyConnection({
      executable: fakeAgy,
      geminiHome: "/unused",
      cwd: here,
      env: {
        ...process.env,
        FAKE_AGY_INIT: path.join(fixtures, "initialize.json"),
        FAKE_AGY_SCRIPT: path.join(fixtures, "prompt-turn.jsonl"),
      },
      client,
      processLedger,
    });
    try {
      const res = await handle.connection.agent.request("session/prompt", {
        sessionId: "b614edf8-02e3-4c28-93d1-0cc2a4db6d5b",
        prompt: [{ type: "text", text: "create hello.txt with hi" }],
      });
      expect(res.stopReason).toBeTruthy();
      expect(updates).toBeGreaterThan(0);
    } finally {
      await handle.close();
    }
  });
});
