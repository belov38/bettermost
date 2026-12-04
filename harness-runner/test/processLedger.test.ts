import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProcessLedger, type ProcessLedgerEntry } from "../src/core/processLedger.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

describe("ProcessLedger", () => {
  let tmpDir: string;
  const spawnedPids: number[] = [];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-ledger-test-"));
  });

  afterEach(async () => {
    for (const pid of spawnedPids.splice(0)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already exited
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("spawns a detached process group, writes a ledger entry, and removes it on graceful stop", async () => {
    const ledger = await ProcessLedger.create({ stateDir: tmpDir });
    const handle = await ledger.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const pid = handle.child.pid!;
    spawnedPids.push(pid);

    const entryPath = path.join(tmpDir, "processes", `${pid}.json`);
    const raw = await fs.readFile(entryPath, "utf8");
    const parsed = JSON.parse(raw) as ProcessLedgerEntry;
    expect(parsed.pgid).toBe(pid);
    expect(parsed.pid).toBe(pid);
    expect(parsed.startTime.length).toBeGreaterThan(0);
    expect(parsed.command).toContain("setInterval");
    expect(parsed.owner.pid).toBe(process.pid);

    await handle.stop();

    expect(isPidAlive(pid)).toBe(false);
    await expect(fs.access(entryPath)).rejects.toThrow();
  });

  it("reaps an orphan process group whose owner died and removes its ledger file", async () => {
    const ledger = await ProcessLedger.create({ stateDir: tmpDir });
    const handle = await ledger.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const pid = handle.child.pid!;
    spawnedPids.push(pid);

    // Simulate the runner that owned this process having died (impossible PID + bogus startTime)
    const entryPath = path.join(tmpDir, "processes", `${pid}.json`);
    const entry = JSON.parse(await fs.readFile(entryPath, "utf8")) as ProcessLedgerEntry;
    const deadOwnerEntry: ProcessLedgerEntry = {
      ...entry,
      owner: { pid: 999_999_999, startTime: "Thu Jan  1 00:00:00 1970" },
    };
    await fs.writeFile(entryPath, JSON.stringify(deadOwnerEntry), "utf8");

    const reaped = await ledger.reapOrphans();
    expect(reaped).toBe(1);
    expect(isPidAlive(pid)).toBe(false);
    await expect(fs.access(entryPath)).rejects.toThrow();
  });

  it("does not touch a process group owned by a live runner", async () => {
    const ledger = await ProcessLedger.create({ stateDir: tmpDir });
    const handle = await ledger.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const pid = handle.child.pid!;
    spawnedPids.push(pid);

    const reaped = await ledger.reapOrphans();
    expect(reaped).toBe(0);
    expect(isPidAlive(pid)).toBe(true);

    await handle.stop();
  });

  it("refuses to kill a recycled PID when startTime or command does not match", async () => {
    const ledger = await ProcessLedger.create({ stateDir: tmpDir });
    const handle = await ledger.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const pid = handle.child.pid!;
    spawnedPids.push(pid);

    const entryPath = path.join(tmpDir, "processes", `${pid}.json`);
    const entry = JSON.parse(await fs.readFile(entryPath, "utf8")) as ProcessLedgerEntry;
    const mismatchedEntry: ProcessLedgerEntry = {
      ...entry,
      startTime: "MISMATCHED_START_TIME",
      owner: { pid: 999_999_999, startTime: "Thu Jan  1 00:00:00 1970" },
    };
    await fs.writeFile(entryPath, JSON.stringify(mismatchedEntry), "utf8");

    const reaped = await ledger.reapOrphans();
    expect(reaped).toBe(0);
    expect(isPidAlive(pid)).toBe(true);
    // Stale file should still be cleaned up
    await expect(fs.access(entryPath)).rejects.toThrow();

    await handle.stop();
  });

  it("keeps ledger entry while grandchildren in PGID outlive leader, stops them cleanly, and makes stop() idempotent", async () => {
    const ledger = await ProcessLedger.create({ stateDir: tmpDir });
    const pidFile = path.join(tmpDir, "grandchild.pid");
    // Leader spawns a grandchild in the SAME process group, writes its PID, then leader exits immediately
    const leaderScript = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      process.exit(0);
    `;
    const handle = await ledger.spawn(process.execPath, ["-e", leaderScript], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const pgid = handle.pgid;
    spawnedPids.push(pgid);

    // Wait for leader to exit and grandchild PID file to appear
    if (handle.child.exitCode === null && handle.child.signalCode === null) {
      await new Promise<void>((resolve) => handle.child.once("exit", () => resolve()));
    }
    let grandchildPid = 0;
    for (let i = 0; i < 40; i++) {
      try {
        grandchildPid = Number(await fs.readFile(pidFile, "utf8"));
        if (grandchildPid > 0) break;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    expect(grandchildPid).toBeGreaterThan(0);
    spawnedPids.push(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Ledger entry MUST still exist because the process group is NOT empty!
    const entryPath = path.join(tmpDir, "processes", `${pgid}.json`);
    await expect(fs.access(entryPath)).resolves.toBeUndefined();

    await handle.stop();
    await handle.stop(); // idempotent second call

    expect(isPidAlive(grandchildPid)).toBe(false);
    await expect(fs.access(entryPath)).rejects.toThrow();
  });

  it("kills the newly spawned process group if writing the ledger entry fails", async () => {
    // Block <stateDir>/processes with a regular file so mkdir/write fails
    await fs.writeFile(path.join(tmpDir, "processes"), "not-a-directory", "utf8");
    const ledger = await ProcessLedger.create({ stateDir: tmpDir });

    const pidFile = path.join(tmpDir, "spawned.pid");
    await expect(
      ledger.spawn(
        process.execPath,
        [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
        ],
        { stdio: ["ignore", "ignore", "ignore"] },
      ),
    ).rejects.toThrow();

    // If the child wrote its PID before being killed, verify it is dead (assert OUTSIDE try/catch!)
    let spawnedPid: number | undefined;
    try {
      spawnedPid = Number(await fs.readFile(pidFile, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
    if (spawnedPid !== undefined) {
      spawnedPids.push(spawnedPid);
      expect(isPidAlive(spawnedPid)).toBe(false);
    }
  });

  it("reapOrphans kills surviving grandchildren in PGID even after the leader process has exited", async () => {
    const ledger = await ProcessLedger.create({ stateDir: tmpDir });
    const pidFile = path.join(tmpDir, "orphan-grandchild.pid");
    const leaderScript = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      process.exit(0);
    `;
    const handle = await ledger.spawn(process.execPath, ["-e", leaderScript], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const pgid = handle.pgid;
    spawnedPids.push(pgid);

    if (handle.child.exitCode === null && handle.child.signalCode === null) {
      await new Promise<void>((resolve) => handle.child.once("exit", () => resolve()));
    }
    // Wait for pidFile to be written
    let grandchildPid = 0;
    for (let i = 0; i < 40; i++) {
      try {
        grandchildPid = Number(await fs.readFile(pidFile, "utf8"));
        if (grandchildPid > 0) break;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    expect(grandchildPid).toBeGreaterThan(0);
    spawnedPids.push(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Wait for the ledger exit handler to persist surviving grandchild identity
    const entryPath = path.join(tmpDir, "processes", `${pgid}.json`);
    let entry: ProcessLedgerEntry | undefined;
    for (let i = 0; i < 40; i++) {
      try {
        const candidate = JSON.parse(await fs.readFile(entryPath, "utf8")) as ProcessLedgerEntry;
        if (candidate.members?.some((m) => m.pid === grandchildPid)) {
          entry = candidate;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(entry).toBeDefined();

    // Simulate dead owner runner in ledger file, then run reapOrphans() from a fresh ProcessLedger
    await fs.writeFile(
      entryPath,
      JSON.stringify({
        ...entry!,
        owner: { pid: 999_999_999, startTime: "Thu Jan  1 00:00:00 1970" },
      }),
      "utf8",
    );

    const freshLedger = await ProcessLedger.create({ stateDir: tmpDir });
    const reaped = await freshLedger.reapOrphans();
    expect(reaped).toBe(1);
    expect(isPidAlive(grandchildPid)).toBe(false);
    await expect(fs.access(entryPath)).rejects.toThrow();
  });

  it("refuses to kill a leaderless process group when recorded member identities do not match (stale/reused PGID)", async () => {
    const ledger = await ProcessLedger.create({ stateDir: tmpDir });
    const pidFile = path.join(tmpDir, "reused-pgid-grandchild.pid");
    const leaderScript = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      process.exit(0);
    `;
    const handle = await ledger.spawn(process.execPath, ["-e", leaderScript], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const pgid = handle.pgid;
    spawnedPids.push(pgid);

    if (handle.child.exitCode === null && handle.child.signalCode === null) {
      await new Promise<void>((resolve) => handle.child.once("exit", () => resolve()));
    }
    let grandchildPid = 0;
    for (let i = 0; i < 40; i++) {
      try {
        grandchildPid = Number(await fs.readFile(pidFile, "utf8"));
        if (grandchildPid > 0) break;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    expect(grandchildPid).toBeGreaterThan(0);
    spawnedPids.push(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(true);

    const entryPath = path.join(tmpDir, "processes", `${pgid}.json`);
    // Overwrite ledger entry with mismatched recorded member identities (simulating a reused PGID)
    const staleEntry: ProcessLedgerEntry = {
      version: 1,
      pgid,
      pid: pgid,
      startTime: "Thu Jan  1 00:00:00 1970",
      command: "stale-old-leader",
      stateDir: path.resolve(tmpDir),
      owner: { pid: 999_999_999, startTime: "Thu Jan  1 00:00:00 1970" },
      members: [
        {
          pid: grandchildPid,
          startTime: "MISMATCHED_START_TIME",
          command: "different-command",
        },
      ],
    };
    await fs.writeFile(entryPath, JSON.stringify(staleEntry), "utf8");

    const freshLedger = await ProcessLedger.create({ stateDir: tmpDir });
    const reaped = await freshLedger.reapOrphans();
    expect(reaped).toBe(0);
    expect(isPidAlive(grandchildPid)).toBe(true);
    await expect(fs.access(entryPath)).rejects.toThrow();

    await handle.stop();
  });
});
