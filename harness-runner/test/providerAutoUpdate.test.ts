import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ManagedCliInstaller, type CliReleaseAsset } from "../src/core/cliInstaller.js";
import {
  acquireWorkLease,
  createFileInstallingMarker,
  ProviderInstallationGate,
} from "../src/core/installationGate.js";
import {
  createAntigravityUpdater,
  createNpmCliUpdater,
  DAY_MS,
  ProviderAutoUpdateCoordinator,
  type ProviderCompatibilityStatus,
  type ProviderUpdater,
  type SeenReleases,
} from "../src/core/providerAutoUpdate.js";
import type { AgentDriverKind } from "../src/protocol/types.js";

describe("ProviderAutoUpdateCoordinator", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-auto-update-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeFakeUpdater(opts: {
    driverKind?: AgentDriverKind;
    installationKey?: string;
    getInstalled: () => string | undefined;
    getLatest: () => string | undefined;
    getCompatibility?: () => ProviderCompatibilityStatus | undefined;
    canUpdate?: boolean;
    onInstall?: (
      version: string,
      canStart: (candidate: string | null) => Promise<boolean>,
    ) => Promise<{ status: "installed" | "skipped" }>;
  }): ProviderUpdater {
    const driverKind = opts.driverKind ?? "codex";
    const installationKey = opts.installationKey ?? `${driverKind}:/opt/bin/${driverKind}`;
    return {
      driverKind,
      async checkLatest() {
        const installed = opts.getInstalled();
        const latest = opts.getLatest();
        const compatibility = opts.getCompatibility?.();
        return {
          installationKey,
          ...(installed ? { installedVersion: installed } : {}),
          ...(latest ? { latestVersion: latest } : {}),
          canUpdate: opts.canUpdate ?? true,
          ...(compatibility ? { compatibility } : {}),
          location: `/opt/bin/${driverKind}`,
        };
      },
      async install(version, ctx) {
        if (opts.onInstall) {
          return opts.onInstall(version, ctx.canStart);
        }
        if (!(await ctx.canStart(version))) {
          return { status: "skipped" };
        }
        return { status: "installed" };
      },
    };
  }

  it("does nothing when opt-in auto-update is disabled", async () => {
    let checked = false;
    const gate = new ProviderInstallationGate();
    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: false,
      installationGate: gate,
      updaters: [
        {
          driverKind: "codex",
          async checkLatest() {
            checked = true;
            return {
              installationKey: "codex:/opt/codex",
              installedVersion: "1.0.0",
              latestVersion: "2.0.0",
              canUpdate: true,
            };
          },
          async install() {
            return { status: "installed" };
          },
        },
      ],
      hasActiveWork: () => false,
      lockDir: path.join(tmpDir, "locks"),
    });

    const summary = await coordinator.sweep();
    expect(checked).toBe(false);
    expect(summary).toEqual({ checked: 0, updated: [], failed: [], skipped: [] });
  });

  it("skips sweeps while the runner or a sibling runner has active turns", async () => {
    let localBusy = true;
    let checkCalls = 0;
    const lockDir = path.join(tmpDir, "locks");
    const gate = new ProviderInstallationGate();

    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: true,
      installationGate: gate,
      updaters: [
        makeFakeUpdater({
          getInstalled: () => "1.0.0",
          getLatest: () => {
            checkCalls += 1;
            return "1.1.0";
          },
        }),
      ],
      hasActiveWork: () => localBusy,
      lockDir,
    });

    // Local runner busy -> skipped before checking.
    await coordinator.sweep();
    expect(checkCalls).toBe(0);

    // Local idle, sibling runner holds work lease -> skipped.
    localBusy = false;
    const siblingLease = await acquireWorkLease(lockDir);
    try {
      await coordinator.sweep();
      expect(checkCalls).toBe(0);
    } finally {
      await siblingLease.release();
    }

    // Both idle -> sweep runs and observes the release.
    await coordinator.sweep();
    expect(checkCalls).toBe(1);
  });

  it("enforces a 24-hour soak period before installing, stops idle servers, and re-probes after update", async () => {
    let nowMs = 10_000_000;
    let installed = "1.0.0";
    const latest = "1.2.0";
    const events: string[] = [];
    const lockDir = path.join(tmpDir, "locks");
    const gate = new ProviderInstallationGate({
      marker: createFileInstallingMarker(lockDir, { now: () => nowMs }),
    });

    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: true,
      installationGate: gate,
      updaters: [
        makeFakeUpdater({
          driverKind: "opencode",
          getInstalled: () => installed,
          getLatest: () => latest,
          onInstall: async (version, canStart) => {
            expect(await canStart(version)).toBe(true);
            events.push(`install:${version}`);
            installed = version;
            return { status: "installed" };
          },
        }),
      ],
      hasActiveWork: () => false,
      prepareForUpdate: async (driverKind) => {
        events.push(`prepare:${driverKind}`);
      },
      onAfterUpdate: async (driverKind) => {
        events.push(`probe:${driverKind}`);
      },
      lockDir,
      now: () => nowMs,
    });

    // Sweep 1 at t=0: observes 1.2.0, starts 24h soak, does not install.
    const s1 = await coordinator.sweep();
    expect(s1.updated).toEqual([]);
    expect(s1.skipped).toEqual(["opencode"]);
    expect(events).toEqual([]);
    expect(coordinator.getSeenReleases().get("opencode:/opt/bin/opencode")).toEqual({
      version: "1.2.0",
      installAt: nowMs + DAY_MS,
      attempts: 0,
    });

    // Sweep 2 at t=23h59m: still soaking, does not install.
    nowMs += DAY_MS - 60_000;
    const s2 = await coordinator.sweep();
    expect(s2.updated).toEqual([]);
    expect(events).toEqual([]);

    // Sweep 3 at t=24h: soak elapsed -> prepares idle server, installs, and re-probes.
    nowMs += 60_000;
    const s3 = await coordinator.sweep();
    expect(s3.updated).toEqual(["opencode"]);
    expect(events).toEqual(["prepare:opencode", "install:1.2.0", "probe:opencode"]);

    // Sweep 4: already on 1.2.0 -> clears seen entry and does not reinstall.
    nowMs += DAY_MS;
    const s4 = await coordinator.sweep();
    expect(s4.updated).toEqual([]);
    expect(coordinator.getSeenReleases().has("opencode:/opt/bin/opencode")).toBe(false);
  });

  it("resets the 24-hour soak when the latest release changes or becomes incompatible/broken", async () => {
    let nowMs = 20_000_000;
    let latest: string | undefined = "2.0.0";
    let compatibility: ProviderCompatibilityStatus | undefined = "supported";
    const installedVersions: string[] = [];
    const gate = new ProviderInstallationGate();

    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: true,
      installationGate: gate,
      updaters: [
        makeFakeUpdater({
          driverKind: "codex",
          getInstalled: () => "1.0.0",
          getLatest: () => latest,
          getCompatibility: () => compatibility,
          onInstall: async (version) => {
            installedVersions.push(version);
            return { status: "installed" };
          },
        }),
      ],
      hasActiveWork: () => false,
      lockDir: path.join(tmpDir, "locks"),
      now: () => nowMs,
    });

    // Observe 2.0.0 at t=0.
    await coordinator.sweep();
    expect(installedVersions).toEqual([]);

    // After 20 hours, 2.0.1 ships -> soak resets to t=20h + 24h!
    nowMs += 20 * 3_600_000;
    latest = "2.0.1";
    await coordinator.sweep();
    expect(installedVersions).toEqual([]);

    // 5 hours later (25h since 2.0.0, only 5h since 2.0.1) -> still soaking!
    nowMs += 5 * 3_600_000;
    await coordinator.sweep();
    expect(installedVersions).toEqual([]);

    // 2.0.1 is marked broken -> seen entry deleted!
    compatibility = "broken";
    await coordinator.sweep();
    expect(coordinator.getSeenReleases().has("codex:/opt/bin/codex")).toBe(false);

    // Even if 2.0.1 later returns as supported, its 24h soak starts fresh.
    compatibility = "supported";
    await coordinator.sweep();
    expect(installedVersions).toEqual([]);

    nowMs += DAY_MS - 1;
    await coordinator.sweep();
    expect(installedVersions).toEqual([]);

    nowMs += 1;
    await coordinator.sweep();
    expect(installedVersions).toEqual(["2.0.1"]);
  });

  it("caps failed update retries at 2 attempts (initial + 1 retry 24h later) and resets on a new release", async () => {
    let nowMs = 30_000_000;
    let latest = "3.0.0";
    let shouldFail = true;
    const attempts: string[] = [];
    const gate = new ProviderInstallationGate();

    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: true,
      installationGate: gate,
      updaters: [
        makeFakeUpdater({
          driverKind: "codex",
          getInstalled: () => "2.0.0",
          getLatest: () => latest,
          onInstall: async (version) => {
            attempts.push(version);
            if (shouldFail) {
              throw new Error("network timeout");
            }
            return { status: "installed" };
          },
        }),
      ],
      hasActiveWork: () => false,
      lockDir: path.join(tmpDir, "locks"),
      now: () => nowMs,
    });

    // Observe 3.0.0 at t=0.
    await coordinator.sweep();
    expect(attempts).toEqual([]);

    // Attempt 1 after 24h -> fails.
    nowMs += DAY_MS;
    const first = await coordinator.sweep();
    expect(first.failed).toEqual(["codex"]);
    expect(attempts).toEqual(["3.0.0"]);

    // 12h later -> backoff still active, no retry yet.
    nowMs += DAY_MS / 2;
    await coordinator.sweep();
    expect(attempts).toEqual(["3.0.0"]);

    // Attempt 2 after another 12h (24h after attempt 1) -> fails.
    nowMs += DAY_MS / 2;
    const second = await coordinator.sweep();
    expect(second.failed).toEqual(["codex"]);
    expect(attempts).toEqual(["3.0.0", "3.0.0"]);

    // Even 7 days later, 3.0.0 has hit MAX_UPDATE_ATTEMPTS (2) and is not retried again.
    nowMs += 7 * DAY_MS;
    await coordinator.sweep();
    expect(attempts).toEqual(["3.0.0", "3.0.0"]);

    // When 3.0.1 lands, attempts reset and after 24h soak it installs cleanly.
    latest = "3.0.1";
    shouldFail = false;
    await coordinator.sweep();
    expect(attempts).toEqual(["3.0.0", "3.0.0"]);

    nowMs += DAY_MS;
    const third = await coordinator.sweep();
    expect(third.updated).toEqual(["codex"]);
    expect(attempts).toEqual(["3.0.0", "3.0.0", "3.0.1"]);
  });

  it("does not consume a retry attempt when a newer release lands mid-drain and canStart skips it", async () => {
    let nowMs = 40_000_000;
    const seen: SeenReleases = new Map([
      ["codex:/opt/bin/codex", { version: "1.5.0", installAt: nowMs, attempts: 0 }],
    ]);
    const gate = new ProviderInstallationGate();

    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: true,
      installationGate: gate,
      seen,
      updaters: [
        makeFakeUpdater({
          driverKind: "codex",
          getInstalled: () => "1.0.0",
          getLatest: () => "1.5.0",
          onInstall: async (_version, canStart) => {
            // Simulate latest changing to 1.5.1 right before install begins.
            const ok = await canStart("1.5.1");
            expect(ok).toBe(false);
            return { status: "skipped" };
          },
        }),
      ],
      hasActiveWork: () => false,
      lockDir: path.join(tmpDir, "locks"),
      now: () => nowMs,
    });

    const summary = await coordinator.sweep();
    expect(summary.updated).toEqual([]);
    expect(summary.skipped).toEqual(["codex"]);
    // Seen entry restarted soak for 1.5.1 with 0 attempts consumed!
    expect(seen.get("codex:/opt/bin/codex")).toEqual({
      version: "1.5.1",
      installAt: nowMs + DAY_MS,
      attempts: 0,
    });
  });

  it("persists seen release soak timestamps across coordinator restarts", async () => {
    let nowMs = 50_000_000;
    const stateFilePath = path.join(tmpDir, "auto-update-state.json");
    const lockDir = path.join(tmpDir, "locks");
    const gate = new ProviderInstallationGate();
    let installedCount = 0;

    const makeCoord = () =>
      new ProviderAutoUpdateCoordinator({
        enabled: true,
        installationGate: gate,
        updaters: [
          makeFakeUpdater({
            driverKind: "antigravity",
            getInstalled: () => "1.5.26",
            getLatest: () => "1.6.0",
            onInstall: async () => {
              installedCount += 1;
              return { status: "installed" };
            },
          }),
        ],
        hasActiveWork: () => false,
        lockDir,
        stateFilePath,
        now: () => nowMs,
      });

    // Pod 1 sees 1.6.0 and persists state before suspending.
    await makeCoord().sweep();
    expect(installedCount).toBe(0);

    // 24 hours later, Pod 2 wakes up with a fresh coordinator and loads persisted soak state.
    nowMs += DAY_MS;
    const summary = await makeCoord().sweep();
    expect(summary.updated).toEqual(["antigravity"]);
    expect(installedCount).toBe(1);
  });

  it("createAntigravityUpdater respects pinned vs latest channel and version compatibility", async () => {
    const installer = new ManagedCliInstaller({
      rootDir: path.join(tmpDir, "clis"),
      tool: "antigravity",
      validate: async () => {},
    });

    const fakeAsset: CliReleaseAsset = {
      version: "1.5.30",
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-1/linux-x64/cli_linux_x64.tar.gz",
      sha512: "a".repeat(128),
      executableName: "antigravity",
    };

    const pinnedUpdater = createAntigravityUpdater({
      installer,
      target: "linux_amd64",
      channel: "pinned",
      resolveLatestAsset: async () => fakeAsset,
      isSupportedVersion: () => true,
    });
    expect((await pinnedUpdater.checkLatest()).canUpdate).toBe(false);

    const latestUpdater = createAntigravityUpdater({
      installer,
      target: "linux_amd64",
      channel: "latest",
      resolveLatestAsset: async () => fakeAsset,
      isSupportedVersion: (v) => v === "1.5.30",
    });
    const check = await latestUpdater.checkLatest();
    expect(check.canUpdate).toBe(true);
    expect(check.latestVersion).toBe("1.5.30");
    expect(check.compatibility).toBe("supported");

    const unsupportedUpdater = createAntigravityUpdater({
      installer,
      target: "linux_amd64",
      channel: "latest",
      resolveLatestAsset: async () => ({ ...fakeAsset, version: "1.4.0" }),
      isSupportedVersion: () => false,
    });
    expect((await unsupportedUpdater.checkLatest()).compatibility).toBe("unsupported");
  });

  it("createNpmCliUpdater detects writable npm prefix, queries registry, and pins exact soaked version", async () => {
    const prefix = path.join(tmpDir, "npm-prefix");
    const pkgDir = path.join(prefix, "node_modules", "@openai", "codex");
    const binDir = path.join(prefix, "node_modules", ".bin");
    const binPath = path.join(binDir, "codex");
    const realEntry = path.join(pkgDir, "bin", "codex.js");

    await fs.mkdir(path.dirname(realEntry), { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@openai/codex", version: "0.174.0", bin: { codex: "bin/codex.js" } }),
    );
    await fs.writeFile(realEntry, "#!/usr/bin/env node\n", { mode: 0o755 });
    await fs.symlink(realEntry, binPath);

    const ranCommands: Array<{ cmd: string; args: ReadonlyArray<string> }> = [];
    const updater = createNpmCliUpdater({
      driverKind: "codex",
      packageName: "@openai/codex",
      binaryPath: binPath,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ version: "0.175.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
      runCommand: async (cmd, args) => {
        ranCommands.push({ cmd, args });
        return { stdout: "", stderr: "" };
      },
    });

    const check = await updater.checkLatest();
    expect(check.canUpdate).toBe(true);
    expect(check.installedVersion).toBe("0.174.0");
    expect(check.latestVersion).toBe("0.175.0");

    const result = await updater.install("0.175.0", {
      canStart: async () => true,
    });
    expect(result.status).toBe("installed");
    expect(ranCommands).toHaveLength(1);
    expect(ranCommands[0]!.cmd).toBe("npm");
    expect(ranCommands[0]!.args).toContain("@openai/codex@0.175.0");
    expect(ranCommands[0]!.args).toContain("--prefix");

    // Missing / non-npm binary cleanly disables auto-update.
    const missingUpdater = createNpmCliUpdater({
      driverKind: "codex",
      packageName: "@openai/codex",
      binaryPath: path.join(tmpDir, "nonexistent-codex"),
    });
    expect((await missingUpdater.checkLatest()).canUpdate).toBe(false);
  });

  it("createNpmCliUpdater skips installation if symlink moves to a different prefix after checkLatest", async () => {
    const makePrefix = async (name: string) => {
      const prefix = path.join(tmpDir, name);
      const pkgDir = path.join(prefix, "node_modules", "@openai", "codex");
      const entry = path.join(pkgDir, "bin", "codex.js");
      await fs.mkdir(path.dirname(entry), { recursive: true });
      await fs.writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "@openai/codex", version: "0.174.0", bin: { codex: "bin/codex.js" } }),
      );
      await fs.writeFile(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
      return entry;
    };

    const entryA = await makePrefix("prefix-a");
    const entryB = await makePrefix("prefix-b");
    const binLink = path.join(tmpDir, "codex-link");
    await fs.symlink(entryA, binLink);

    let ranNpm = false;
    const updater = createNpmCliUpdater({
      driverKind: "codex",
      packageName: "@openai/codex",
      binaryPath: binLink,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ version: "0.175.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
      runCommand: async () => {
        ranNpm = true;
        return { stdout: "", stderr: "" };
      },
    });

    const check = await updater.checkLatest();
    expect(check.canUpdate).toBe(true);

    // Move symlink to prefix B before install runs.
    await fs.unlink(binLink);
    await fs.symlink(entryB, binLink);

    const res = await updater.install("0.175.0", {
      expectedInstallationKey: check.installationKey,
      ...(check.location ? { expectedLocation: check.location } : {}),
      canStart: async () => true,
    });
    expect(res.status).toBe("skipped");
    expect(ranNpm).toBe(false);
  });

  it("skips auto-update when a sibling runner holds an active execution admission lease", async () => {
    let nowMs = 60_000_000;
    const lockDir = path.join(tmpDir, "dekker-locks");
    const marker = createFileInstallingMarker(lockDir, { now: () => nowMs });
    const runnerA = new ProviderInstallationGate({ marker, pollIntervalMs: 10 });
    const runnerB = new ProviderInstallationGate({ marker, pollIntervalMs: 10 });
    runnerB.setInstallationResolver(() => ({ provider: "codex", location: "/opt/bin/codex" }));

    const seen: SeenReleases = new Map([
      ["codex:/opt/bin/codex", { version: "2.0.0", installAt: nowMs, attempts: 0 }],
    ]);
    let installed = false;
    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: true,
      installationGate: runnerA,
      seen,
      updaters: [
        makeFakeUpdater({
          driverKind: "codex",
          getInstalled: () => "1.0.0",
          getLatest: () => "2.0.0",
          onInstall: async () => {
            installed = true;
            return { status: "installed" };
          },
        }),
      ],
      hasActiveWork: () => false,
      lockDir,
      now: () => nowMs,
    });

    const releaseSiblingTurn = await runnerB.acquireExecutionPermit("codex");
    try {
      const s1 = await coordinator.sweep();
      expect(s1.updated).toEqual([]);
      expect(installed).toBe(false);
    } finally {
      await releaseSiblingTurn();
    }

    const s2 = await coordinator.sweep();
    expect(s2.updated).toEqual(["codex"]);
    expect(installed).toBe(true);
  });

  it("never downgrades when advertised latest version is older than installed version", async () => {
    let nowMs = 70_000_000;
    let installed = false;
    const gate = new ProviderInstallationGate();
    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: true,
      installationGate: gate,
      updaters: [
        makeFakeUpdater({
          driverKind: "codex",
          getInstalled: () => "2.0.0",
          getLatest: () => "1.9.0",
          onInstall: async () => {
            installed = true;
            return { status: "installed" };
          },
        }),
      ],
      hasActiveWork: () => false,
      lockDir: path.join(tmpDir, "downgrade-locks"),
      now: () => nowMs,
    });

    await coordinator.sweep();
    nowMs += DAY_MS * 2;
    await coordinator.sweep();
    expect(installed).toBe(false);
    expect(coordinator.getSeenReleases().size).toBe(0);
  });

  it("does not charge prepareForUpdate or lock acquisition failures against the install retry budget", async () => {
    let nowMs = 80_000_000;
    let prepFails = true;
    let installCount = 0;
    const gate = new ProviderInstallationGate();
    const seen: SeenReleases = new Map([
      ["codex:/opt/bin/codex", { version: "2.0.0", installAt: nowMs, attempts: 0 }],
    ]);

    const coordinator = new ProviderAutoUpdateCoordinator({
      enabled: true,
      installationGate: gate,
      seen,
      updaters: [
        makeFakeUpdater({
          driverKind: "codex",
          getInstalled: () => "1.0.0",
          getLatest: () => "2.0.0",
          onInstall: async () => {
            installCount += 1;
            return { status: "installed" };
          },
        }),
      ],
      hasActiveWork: () => false,
      prepareForUpdate: async () => {
        if (prepFails) {
          throw new Error("process group still alive");
        }
      },
      lockDir: path.join(tmpDir, "prep-fail-locks"),
      now: () => nowMs,
    });

    // Three consecutive prepareForUpdate failures must NOT exhaust the 2-attempt install budget.
    for (let i = 0; i < 3; i += 1) {
      const res = await coordinator.sweep();
      expect(res.failed).toEqual(["codex"]);
      expect(seen.get("codex:/opt/bin/codex")?.attempts).toBe(0);
    }

    // Once prepareForUpdate succeeds, installation runs immediately.
    prepFails = false;
    const ok = await coordinator.sweep();
    expect(ok.updated).toEqual(["codex"]);
    expect(installCount).toBe(1);
    expect(seen.get("codex:/opt/bin/codex")?.attempts).toBe(1);
  });

  it("reloads shared state file under lock so a second runner cannot exceed MAX_UPDATE_ATTEMPTS", async () => {
    let nowMs = 90_000_000;
    const lockDir = path.join(tmpDir, "shared-budget-locks");
    const stateFilePath = path.join(tmpDir, "shared-state.json");
    const gate = new ProviderInstallationGate();
    let installCalls = 0;

    const makeRunner = () =>
      new ProviderAutoUpdateCoordinator({
        enabled: true,
        installationGate: gate,
        updaters: [
          makeFakeUpdater({
            driverKind: "codex",
            getInstalled: () => "1.0.0",
            getLatest: () => "2.0.0",
            onInstall: async () => {
              installCalls += 1;
              throw new Error("installer failed");
            },
          }),
        ],
        hasActiveWork: () => false,
        lockDir,
        stateFilePath,
        now: () => nowMs,
      });

    const runnerA = makeRunner();
    const runnerB = makeRunner();

    // Both runners observe 2.0.0 initially (attempts = 0).
    await runnerA.sweep();
    await runnerB.sweep();

    // Runner A exhausts both retry attempts across 2 days.
    nowMs += DAY_MS;
    await runnerA.sweep();
    nowMs += DAY_MS;
    await runnerA.sweep();
    expect(installCalls).toBe(2);

    // Runner B (which cached attempts=0 in memory earlier) must reload the shared budget under
    // lock and skip instead of running a 3rd attempt.
    nowMs += DAY_MS;
    const resB = await runnerB.sweep();
    expect(installCalls).toBe(2);
    expect(resB.skipped).toEqual(["codex"]);
  });

  it("rejects standalone executables whose ancestor happens to contain node_modules/<pkg>", async () => {
    const workDir = path.join(tmpDir, "work");
    const standaloneBin = path.join(workDir, "bin", "codex");
    const depPkgDir = path.join(workDir, "node_modules", "@openai", "codex");
    const depEntry = path.join(depPkgDir, "bin", "codex.js");

    await fs.mkdir(path.dirname(standaloneBin), { recursive: true });
    await fs.mkdir(path.dirname(depEntry), { recursive: true });
    await fs.writeFile(standaloneBin, "#!/bin/sh\n", { mode: 0o755 });
    await fs.writeFile(depEntry, "#!/usr/bin/env node\n", { mode: 0o755 });
    await fs.writeFile(
      path.join(depPkgDir, "package.json"),
      JSON.stringify({ name: "@openai/codex", version: "0.174.0", bin: { codex: "bin/codex.js" } }),
    );

    const updater = createNpmCliUpdater({
      driverKind: "codex",
      packageName: "@openai/codex",
      binaryPath: standaloneBin,
    });
    expect((await updater.checkLatest()).canUpdate).toBe(false);
  });
});
