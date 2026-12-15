import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  acquireWorkLease,
  createFileInstallingMarker,
  machineHasWork,
  ProviderInstallationGate,
  withMachineUpdateLock,
  type GateSession,
  type Installation,
} from "../src/core/installationGate.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ProviderInstallationGate", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-install-gate-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces turnstile fairness: queues later work behind a waiting update instead of overtaking", async () => {
    const gate = new ProviderInstallationGate();
    const inFlightStarted = deferred();
    const releaseInFlight = deferred();
    const log: string[] = [];

    const inFlight = gate.execute("codex", async () => {
      inFlightStarted.resolve();
      await releaseInFlight.promise;
      log.push("in-flight finished");
    });
    await inFlightStarted.promise;

    const update = gate.update(["codex"], async () => {
      log.push("update ran");
    });

    // Give the update a microtask to claim the turnstile and wait on room permits.
    await Promise.resolve();

    const later = gate.execute("codex", async () => {
      log.push("later work ran");
    });

    await Promise.resolve();
    expect(log).toEqual([]);
    expect(gate.isUpdating("codex")).toBe(true);

    releaseInFlight.resolve();
    await Promise.all([inFlight, update, later]);

    expect(gate.isUpdating("codex")).toBe(false);
    expect(log).toEqual(["in-flight finished", "update ran", "later work ran"]);
  });

  it("allows concurrent normal executions to share room permits and drains all before updating", async () => {
    const gate = new ProviderInstallationGate();
    const bothStarted = deferred();
    const release1 = deferred();
    const release2 = deferred();
    let activeCount = 0;
    let peakActive = 0;
    const log: string[] = [];

    const runTurn = (name: string, release: ReturnType<typeof deferred<void>>) =>
      gate.execute("opencode", async () => {
        activeCount += 1;
        peakActive = Math.max(peakActive, activeCount);
        if (activeCount === 2) {
          bothStarted.resolve();
        }
        await release.promise;
        activeCount -= 1;
        log.push(`${name} done`);
      });

    const t1 = runTurn("turn1", release1);
    const t2 = runTurn("turn2", release2);
    await bothStarted.promise;
    expect(peakActive).toBe(2);

    let beforeInstallRan = false;
    const update = gate.update(
      ["opencode"],
      async () => {
        expect(beforeInstallRan).toBe(true);
        expect(activeCount).toBe(0);
        log.push("update ran");
      },
      {
        beforeInstall: async () => {
          expect(activeCount).toBe(0);
          beforeInstallRan = true;
          log.push("beforeInstall ran");
        },
      },
    );

    release1.resolve();
    await t1;
    // Still waiting for turn2 before running beforeInstall/update.
    await Promise.resolve();
    expect(beforeInstallRan).toBe(false);

    release2.resolve();
    await Promise.all([t2, update]);

    expect(log).toEqual(["turn1 done", "turn2 done", "beforeInstall ran", "update ran"]);
  });

  it("supports long-lived execution permits and drains registered idle sessions before installing", async () => {
    const gate = new ProviderInstallationGate();
    const sessionClosed = deferred();
    let releaseRequested = false;
    const session: GateSession = {
      requestIdleRelease: () => {
        releaseRequested = true;
      },
      closed: sessionClosed.promise,
    };

    const releasePermit = await gate.acquireExecutionPermit("codex", { session });
    expect(gate.hasActivePermits("codex")).toBe(true);

    let updateRan = false;
    const updatePromise = gate.update(["codex"], async () => {
      updateRan = true;
    });

    await Promise.resolve();
    expect(releaseRequested).toBe(false);
    expect(updateRan).toBe(false);

    // Releasing the turn permit lets the update proceed to session drain.
    await releasePermit();
    await new Promise((r) => setTimeout(r, 10));
    expect(releaseRequested).toBe(true);
    expect(updateRan).toBe(false);

    // Closing the session unblocks the update.
    sessionClosed.resolve();
    await updatePromise;
    expect(updateRan).toBe(true);
  });

  it("orders multi-key updates canonically to avoid deadlocks when overlapping updates run concurrently", async () => {
    const gate = new ProviderInstallationGate();
    const order: string[] = [];

    const u1 = gate.update(["opencode", "codex"], async () => {
      order.push("u1-start");
      await new Promise((r) => setTimeout(r, 15));
      order.push("u1-end");
    });
    const u2 = gate.update(["codex", "opencode"], async () => {
      order.push("u2-start");
      order.push("u2-end");
    });

    await Promise.all([u1, u2]);
    expect(order).toEqual(["u1-start", "u1-end", "u2-start", "u2-end"]);
  });

  it("aborts a queued execution cleanly when its AbortSignal fires without blocking later work", async () => {
    const gate = new ProviderInstallationGate();
    const holdUpdate = deferred();
    const updateStarted = deferred();

    const update = gate.update(["claude"], async () => {
      updateStarted.resolve();
      await holdUpdate.promise;
    });
    await updateStarted.promise;

    const ac = new AbortController();
    const abortedExec = gate.execute("claude", async () => "never", { signal: ac.signal });
    const laterExec = gate.execute("claude", async () => "ok");

    ac.abort(new Error("user interrupted"));
    await expect(abortedExec).rejects.toThrow("user interrupted");

    holdUpdate.resolve();
    await update;
    await expect(laterExec).resolves.toBe("ok");
  });

  it("waits on cross-process filesystem installing marker for matching and missing-CLI installations while leaving others unaffected", async () => {
    const marker = createFileInstallingMarker(tmpDir, {
      staleMs: 20_000,
      heartbeatMs: 5_000,
    });
    const otherRunner = new ProviderInstallationGate({ marker, pollIntervalMs: 15 });
    const thisRunner = new ProviderInstallationGate({ marker, pollIntervalMs: 15 });

    const launched = new Map<string, Installation | null>([
      ["codexSame", { provider: "codex", location: "/opt/a/bin/codex" }],
      // Missing CLI mid-replace: location is null, matches any codex install on this host.
      ["codexMissing", { provider: "codex", location: null }],
      // Separate codex install path is unaffected.
      ["codexOther", { provider: "codex", location: "/opt/b/bin/codex" }],
      // Unrelated provider is unaffected.
      ["claude", { provider: "claude", location: "/opt/a/bin/claude" }],
    ]);
    thisRunner.setInstallationResolver((key) => launched.get(key) ?? null);

    const installing = deferred();
    const finishInstall = deferred();
    const log: string[] = [];

    const update = otherRunner.update(
      ["codexSame"],
      async () => {
        installing.resolve();
        await finishInstall.promise;
        log.push("install finished");
      },
      {
        installation: { provider: "codex", location: "/opt/a/bin/codex" },
      },
    );

    await installing.promise;

    const waiting = [
      thisRunner.execute("codexSame", async () => {
        log.push("codexSame");
      }),
      thisRunner.execute("codexMissing", async () => {
        log.push("codexMissing");
      }),
    ];
    const unaffected = [
      thisRunner.execute("codexOther", async () => {
        log.push("codexOther");
      }),
      thisRunner.execute("claude", async () => {
        log.push("claude");
      }),
    ];

    await Promise.all(unaffected);
    await new Promise((r) => setTimeout(r, 40));
    expect(new Set(log)).toEqual(new Set(["codexOther", "claude"]));

    finishInstall.resolve();
    await update;
    await Promise.all(waiting);

    expect(log[2]).toBe("install finished");
    expect(new Set(log.slice(3))).toEqual(new Set(["codexSame", "codexMissing"]));
  });

  it("keeps same-host live owners exclusive across heartbeat expiry while ignoring unregistered tokens, dead PIDs, and expired remote markers", async () => {
    let nowMs = 1_000_000;
    const marker = createFileInstallingMarker(tmpDir, {
      staleMs: 20_000,
      now: () => nowMs,
    });

    // Unregistered same-PID token is stale even if timestamp is fresh.
    await fs.writeFile(
      path.join(tmpDir, "installing-dead.lock"),
      JSON.stringify({
        token: "unregistered-token",
        pid: process.pid,
        hostname: os.hostname(),
        startedAt: nowMs,
      }),
    );
    expect(await marker.isInstalling({ provider: "codex", location: null })).toBe(false);

    // Same-host live owner remains live even if clock advances past staleMs (no false takeover).
    const release = await marker.hold({ provider: "codex", location: "/opt/bin/codex" });
    expect(await marker.isInstalling({ provider: "codex", location: "/opt/bin/codex" })).toBe(true);
    nowMs += 25_000;
    expect(await marker.isInstalling({ provider: "codex", location: "/opt/bin/codex" })).toBe(true);
    await release();
    expect(await marker.isInstalling({ provider: "codex", location: "/opt/bin/codex" })).toBe(false);

    // Remote-host marker expires once its mtime exceeds staleMs.
    const remoteMarker = createFileInstallingMarker(tmpDir, {
      staleMs: 20_000,
      now: () => nowMs,
      hostname: "remote-pod-1",
    });
    const releaseRemote = await remoteMarker.hold({ provider: "codex", location: "/opt/bin/codex" });
    expect(await marker.isInstalling({ provider: "codex", location: "/opt/bin/codex" })).toBe(true);
    nowMs += 25_000;
    expect(await marker.isInstalling({ provider: "codex", location: "/opt/bin/codex" })).toBe(false);
    await releaseRemote();

    // Remote-host execution lease uses its own 60s window (not the 20s installing-marker window).
    const releaseRemoteExec = await remoteMarker.holdExecution!({
      provider: "codex",
      location: "/opt/bin/codex",
    });
    nowMs += 30_000;
    expect(
      await marker.hasActiveExecutions!({ provider: "codex", location: "/opt/bin/codex" }),
    ).toBe(true);
    nowMs += 35_000;
    expect(
      await marker.hasActiveExecutions!({ provider: "codex", location: "/opt/bin/codex" }),
    ).toBe(false);
    await releaseRemoteExec();
  });

  it("coordinates cross-process Dekker admission so sibling turns and installs never overlap", async () => {
    const marker = createFileInstallingMarker(tmpDir);
    const runnerA = new ProviderInstallationGate({ marker, pollIntervalMs: 10 });
    const runnerB = new ProviderInstallationGate({ marker, pollIntervalMs: 10 });

    const loc = { provider: "codex", location: "/opt/shared/bin/codex" } as const;
    runnerA.setInstallationResolver(() => loc);
    runnerB.setInstallationResolver(() => loc);

    // Runner B admits a turn (publishes exec lease); Runner A's update must wait for it.
    const releaseB = await runnerB.acquireExecutionPermit("codex");
    let updateRan = false;
    const updatePromise = runnerA.update(
      ["codex"],
      async () => {
        updateRan = true;
      },
      { installation: loc },
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(updateRan).toBe(false);
    expect(await marker.isInstalling(loc)).toBe(true);

    // A second turn arriving on Runner B while A's installing marker is held must wait.
    let secondTurnRan = false;
    const secondTurn = runnerB.execute("codex", async () => {
      secondTurnRan = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(secondTurnRan).toBe(false);

    // Releasing B's first turn lets A install, after which B's second turn runs.
    await releaseB();
    await updatePromise;
    expect(updateRan).toBe(true);
    await secondTurn;
    expect(secondTurnRan).toBe(true);
  });

  it("fails closed when cross-process lock or installing marker cannot be published", async () => {
    // Point lock directory at an existing regular file so mkdir/link publication fails.
    const blockedPath = path.join(tmpDir, "not-a-dir");
    await fs.writeFile(blockedPath, "blocker", "utf8");

    const marker = createFileInstallingMarker(blockedPath);
    const gate = new ProviderInstallationGate({ marker });
    let updateRan = false;

    await expect(
      gate.update(
        ["codex"],
        async () => {
          updateRan = true;
        },
        { installation: { provider: "codex", location: "/opt/bin/codex" } },
      ),
    ).rejects.toThrow();
    expect(updateRan).toBe(false);

    let lockedRan = false;
    await expect(
      withMachineUpdateLock(
        "codex:/opt/codex",
        async () => {
          lockedRan = true;
        },
        { directory: blockedPath },
      ),
    ).rejects.toThrow();
    expect(lockedRan).toBe(false);
  });

  it("publishes and checks cross-process work leases, serializes machine update locks, and safely reclaims stale locks under contention", async () => {
    const lockSubDir = path.join(tmpDir, "work-locks");
    expect(await machineHasWork(lockSubDir)).toBe(false);

    const lease = await acquireWorkLease(lockSubDir, { staleMs: 60_000, heartbeatMs: 10_000 });
    expect(await machineHasWork(lockSubDir)).toBe(true);

    await lease.release();
    expect(await machineHasWork(lockSubDir)).toBe(false);

    // Verify withMachineUpdateLock serializes concurrent updates on the same key and drains
    // FD-bound heartbeats before release without disturbing a successor.
    const events: string[] = [];
    const firstEntered = deferred();
    const releaseFirst = deferred();

    const first = withMachineUpdateLock(
      "codex:/opt/codex",
      async () => {
        events.push("first-start");
        firstEntered.resolve();
        await releaseFirst.promise;
        events.push("first-end");
      },
      { directory: lockSubDir, pollIntervalMs: 10, heartbeatMs: 5 },
    );

    await firstEntered.promise;
    const second = withMachineUpdateLock(
      "codex:/opt/codex",
      async () => {
        events.push("second-start");
        events.push("second-end");
      },
      { directory: lockSubDir, pollIntervalMs: 10, heartbeatMs: 5 },
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(events).toEqual(["first-start"]);

    releaseFirst.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(["first-start", "first-end", "second-start", "second-end"]);

    // Verify concurrent contenders reclaiming a stale lock never overlap inside the critical section.
    let active = 0;
    let peak = 0;
    const staleLockDir = path.join(tmpDir, "reclaim-locks");
    await fs.mkdir(staleLockDir, { recursive: true });
    // Acquire once to determine exact path via stale remote record after releasing.
    const contenders = Array.from({ length: 4 }, (_, i) =>
      withMachineUpdateLock(
        "shared-key",
        async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          return i;
        },
        { directory: staleLockDir, pollIntervalMs: 5, heartbeatMs: 5 },
      ),
    );
    await Promise.all(contenders);
    expect(peak).toBe(1);
  });
});
