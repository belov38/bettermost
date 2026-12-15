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
  type ClaudeGroupChildProcess,
} from "../src/drivers/claude/processGroup.js";

/**
 * Checks whether a PID is still actively executing.
 * Treats EPERM as uncertain (alive); only ESRCH or Linux zombie/dead `/proc/<pid>/stat`
 * state proves the process has stopped executing (handling containers with non-reaping PID 1).
 */
function isProcessExecuting(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ESRCH") {
      return false;
    }
    return true;
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeIdx = stat.lastIndexOf(")");
      if (closeIdx !== -1) {
        const state = stat.slice(closeIdx + 2).trim()[0];
        if (state === "Z" || state === "X") {
          return false;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return false;
      }
    }
  }
  return true;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function waitForChildExit(
  child: ClaudeGroupChildProcess,
  timeoutMs = 5_000,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for child exit`));
    }, timeoutMs);
    child.once("exit", onExit);
  });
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
    const readyMarker = path.join(tmpDir, "ready");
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
      `#!/bin/sh\ntrap '' TERM\n: > '${readyMarker}'\nexec /bin/sleep 600\n`,
      { mode: 0o755 },
    );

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
      // Bounded readiness wait: fails promptly if the fake CLI exits before becoming ready.
      await waitUntil(
        () => fs.existsSync(readyMarker) || child.exitCode !== null || child.signalCode !== null,
        5_000,
      );
      expect(fs.existsSync(readyMarker)).toBe(true);

      // Simulate runner crash: kernel closes all parent-held pipes including fd 3.
      for (const pipe of child.stdio) {
        pipe?.destroy();
      }

      await waitForChildExit(child, 5_000);
      await waitUntil(() => !isProcessExecuting(pid), 5_000);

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
        if (child.exitCode !== null || child.signalCode !== null) return true;
        if (!fs.existsSync(grandchildPidFile)) return false;
        const raw = fs.readFileSync(grandchildPidFile, "utf8").trim();
        grandchildPid = Number(raw);
        return Number.isSafeInteger(grandchildPid) && grandchildPid > 0;
      }, 5_000);
      expect(grandchildPid).toBeGreaterThan(0);
      expect(isProcessExecuting(grandchildPid)).toBe(true);

      // Abort signal triggers SIGTERM -> SIGKILL escalation for the whole process group
      abortController.abort(new Error("shutdown"));
      await waitForChildExit(child, 5_000);
      await waitUntil(
        () => !isProcessExecuting(pid) && !isProcessExecuting(grandchildPid),
        5_000,
      );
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

  it("replaces a longer pending SIGKILL escalation timer when terminateGroup is called with a shorter grace", async () => {
    const cliPath = path.join(tmpDir, "fake-claude-short-grace.sh");
    const readyMarker = path.join(tmpDir, "ready-short-grace");

    await fsp.writeFile(
      cliPath,
      `#!/bin/sh\ntrap '' TERM\n: > '${readyMarker}'\nexec /bin/sleep 600\n`,
      { mode: 0o755 },
    );

    const abortController = new AbortController();
    const child = spawnClaudeProcessGroup(
      {
        command: cliPath,
        args: [],
        cwd: tmpDir,
        env: { ...process.env, PATH: "/usr/bin:/bin" },
        signal: abortController.signal,
      },
      { killGraceSeconds: 10 },
    );

    const pid = child.pid!;
    try {
      await waitUntil(
        () => fs.existsSync(readyMarker) || child.exitCode !== null || child.signalCode !== null,
        5_000,
      );
      expect(fs.existsSync(readyMarker)).toBe(true);

      const startedAt = Date.now();
      // Abort arms the default 10s timer; subsequent 400ms shutdown grace must shorten it,
      // and a later 10s call must not extend the shorter deadline.
      abortController.abort(new Error("driver_shutdown"));
      child.terminateGroup(400);
      child.terminateGroup(10_000);

      await waitForChildExit(child, 3_000);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    } finally {
      signalProcessGroup(pid, "SIGKILL");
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
