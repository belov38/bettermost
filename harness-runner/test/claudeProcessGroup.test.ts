import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ClaudeDriver,
  type ClaudeQueryFn,
  type ClaudeQueryHandle,
  type ClaudeQueryInvocation,
} from "../src/drivers/claude/claudeDriver.js";
import {
  buildClaudeGroupWatchScript,
  CLAUDE_GROUP_WATCH_SCRIPT,
  signalProcessGroup,
  spawnClaudeProcessGroup,
} from "../src/drivers/claude/processGroup.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe.skipIf(process.platform === "win32")("spawnClaudeProcessGroup", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bm-claude-pg-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("prepends /usr/bin:/bin before inherited PATH in the watcher script so a hung mount cannot stall SIGKILL", () => {
    expect(CLAUDE_GROUP_WATCH_SCRIPT).toContain("PATH=/usr/bin:/bin${PATH:+:$PATH}");
    expect(CLAUDE_GROUP_WATCH_SCRIPT).toContain("trap '' TERM");
    expect(CLAUDE_GROUP_WATCH_SCRIPT).toContain("kill -TERM 0");
    expect(CLAUDE_GROUP_WATCH_SCRIPT).toContain("kill -KILL 0");
    expect(buildClaudeGroupWatchScript(2)).toContain("sleep 2");
  });

  it("kills a SIGTERM-ignoring CLI when runner pipes close without invoking a shadowed sleep in PATH", async () => {
    const cliPath = path.join(tmpDir, "fake-claude.sh");
    const aliveFifo = path.join(tmpDir, "alive");
    const shadowBinDir = path.join(tmpDir, "bin");
    const shadowSleep = path.join(shadowBinDir, "sleep");
    const shadowMarker = path.join(tmpDir, "shadow-slept");

    await fsp.mkdir(shadowBinDir, { recursive: true });
    await fsp.writeFile(
      shadowSleep,
      `#!/bin/sh\n: > '${shadowMarker}'\nexec /bin/sleep 600\n`,
      { mode: 0o755 },
    );
    await fsp.writeFile(
      cliPath,
      `#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 600 > '${aliveFifo}'\n`,
      { mode: 0o755 },
    );
    execFileSync("mkfifo", [aliveFifo]);

    const abortController = new AbortController();
    const child = spawnClaudeProcessGroup(
      {
        command: cliPath,
        args: [],
        cwd: tmpDir,
        env: { ...process.env, PATH: `${shadowBinDir}:/usr/bin:/bin` },
        signal: abortController.signal,
      },
      { killGraceSeconds: 1 },
    );

    const pid = child.pid!;
    expect(pid).toBeGreaterThan(0);

    try {
      // Opening the FIFO for reading unblocks once the fake CLI has opened it for writing,
      // and EOF fires once the CLI dies (closing the write end).
      const fifoStream = fs.createReadStream(aliveFifo);
      const cliStarted = new Promise<void>((resolve, reject) => {
        fifoStream.once("open", () => resolve());
        fifoStream.once("error", reject);
      });
      const cliStopped = new Promise<void>((resolve, reject) => {
        fifoStream.once("end", () => resolve());
        fifoStream.once("close", () => resolve());
        fifoStream.once("error", reject);
      });
      fifoStream.resume();

      await cliStarted;

      // Simulate runner crash: kernel closes all parent-held pipes including fd 3.
      for (const pipe of child.stdio) {
        pipe?.destroy();
      }

      await cliStopped;
      await waitUntil(() => !isPidAlive(pid), 5_000);

      // The watcher must have used /usr/bin or /bin sleep, never the shadowed PATH entry.
      expect(fs.existsSync(shadowMarker)).toBe(false);
    } finally {
      signalProcessGroup(pid, "SIGKILL");
    }
  });

  it("kills a SIGTERM-ignoring CLI and its grandchild process on abort/terminateGroup", async () => {
    const cliPath = path.join(tmpDir, "fake-claude-grandchild.sh");
    const grandchildPidFile = path.join(tmpDir, "grandchild.pid");

    await fsp.writeFile(
      cliPath,
      [
        "#!/bin/sh",
        "trap '' TERM",
        "(/bin/sleep 600) &",
        `echo $! > '${grandchildPidFile}'`,
        "wait",
      ].join("\n"),
      { mode: 0o755 },
    );

    const abortController = new AbortController();
    const stderrChunks: string[] = [];
    const child = spawnClaudeProcessGroup(
      {
        command: cliPath,
        args: [],
        cwd: tmpDir,
        env: { ...process.env, PATH: "/usr/bin:/bin" },
        signal: abortController.signal,
      },
      {
        killGraceSeconds: 1,
        onStderr: (chunk) => stderrChunks.push(chunk),
      },
    );

    const pid = child.pid!;
    let grandchildPid = 0;

    try {
      await waitUntil(() => {
        if (!fs.existsSync(grandchildPidFile)) return false;
        const raw = fs.readFileSync(grandchildPidFile, "utf8").trim();
        grandchildPid = Number(raw);
        return Number.isSafeInteger(grandchildPid) && grandchildPid > 0;
      });
      expect(isPidAlive(grandchildPid)).toBe(true);

      // Abort signal triggers SIGTERM -> SIGKILL escalation for the whole process group
      abortController.abort(new Error("shutdown"));
      await waitUntil(() => !isPidAlive(pid) && !isPidAlive(grandchildPid), 5_000);
      expect(stderrChunks).toBeDefined();
    } finally {
      signalProcessGroup(pid, "SIGKILL");
      if (grandchildPid > 0) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("wires spawnClaudeCodeProcess into SDK query options on POSIX for both probe and turns", async () => {
    const invocations: ClaudeQueryInvocation[] = [];
    const mockQuery: ClaudeQueryFn = (params) => {
      invocations.push(params);
      async function* stream() {
        yield { type: "system", subtype: "init", session_id: "claude_pg_sess" };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude_pg_sess",
          result: "ok",
        };
      }
      const handle = stream() as unknown as ClaudeQueryHandle;
      (handle as unknown as Record<string, unknown>).interrupt = async () => undefined;
      (handle as unknown as Record<string, unknown>).close = () => {};
      return handle;
    };

    const driver = new ClaudeDriver({
      workspaceRoot: tmpDir,
      claudeConfigDir: path.join(tmpDir, "cfg"),
      probeCliVersionFn: async () => "2.1.10",
      queryFn: mockQuery,
    });
    try {
      await driver.probe();
      expect(invocations).toHaveLength(1);
      expect(typeof invocations[0]!.options?.spawnClaudeCodeProcess).toBe("function");

      const done = new Promise<void>((resolve) => {
        driver.setEventListener((ev) => {
          if (ev.kind === "run.completed") resolve();
        });
      });
      await driver.startTurn({
        runId: "run_pg_wire",
        threadId: "th_pg_wire",
        runtimeMode: "auto",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Hello",
      });
      await done;

      expect(invocations).toHaveLength(2);
      expect(typeof invocations[1]!.options?.spawnClaudeCodeProcess).toBe("function");
    } finally {
      await driver.shutdown();
    }
  });
});
