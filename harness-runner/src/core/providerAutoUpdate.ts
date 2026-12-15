// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ 994926253a, MIT License, Copyright (c) T3 Tools).
import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

import type { AgentDriverKind } from "../protocol/types.js";
import type { CliReleaseAsset, ManagedCliInstaller } from "./cliInstaller.js";
import {
  acquireWorkLease,
  defaultLockDirectory,
  machineHasWork,
  withMachineUpdateLock,
  type GateLogFn,
  type LocatedInstallation,
  type ProviderInstallationGate,
  type WorkLeaseHandle,
} from "./installationGate.js";

const execFileAsync = promisify(execFile);

export const DAY_MS = 86_400_000;
export const MAX_UPDATE_ATTEMPTS = 2;
export const DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS = 5 * 60_000;
export const DEFAULT_AUTO_UPDATE_INTERVAL_MS = 30 * 60_000;
const NPM_REGISTRY_TIMEOUT_MS = 15_000;
const NPM_INSTALL_TIMEOUT_MS = 5 * 60_000;

export type ProviderCompatibilityStatus = "supported" | "unknown" | "broken" | "unsupported";

/** Per installation: its latest observed release, when it may next be installed, and attempts so far. */
export interface SeenReleaseEntry {
  version: string;
  installAt: number;
  attempts: number;
}

export type SeenReleases = Map<string, SeenReleaseEntry>;

export interface ProviderUpdateCheck {
  readonly installationKey: string;
  readonly installedVersion?: string;
  readonly latestVersion?: string;
  readonly canUpdate: boolean;
  readonly compatibility?: ProviderCompatibilityStatus;
  readonly location?: string;
}

export interface ProviderUpdaterInstallContext {
  readonly signal?: AbortSignal;
  /**
   * Installation identity and resolved path that were checked and locked before the gate wait.
   * Updaters must verify the target still matches before modifying files on disk.
   */
  readonly expectedInstallationKey?: string;
  readonly expectedLocation?: string;
  /**
   * Re-evaluated once locks and turn drain are held, with the exact version about to be installed
   * (or `null` if the installer cannot name a version ahead of time). Returning `false` skips the
   * install without consuming a retry attempt.
   */
  readonly canStart: (candidateVersion: string | null) => Promise<boolean>;
}

export interface ProviderUpdaterInstallResult {
  readonly status: "installed" | "skipped";
  readonly message?: string;
}

export interface ProviderUpdater {
  readonly driverKind: AgentDriverKind;
  readonly lockKey?: string;
  checkLatest(signal?: AbortSignal): Promise<ProviderUpdateCheck>;
  install(
    targetVersion: string,
    ctx: ProviderUpdaterInstallContext,
  ): Promise<ProviderUpdaterInstallResult>;
}

export interface SweepSummary {
  readonly checked: number;
  readonly updated: ReadonlyArray<AgentDriverKind>;
  readonly failed: ReadonlyArray<AgentDriverKind>;
  readonly skipped: ReadonlyArray<AgentDriverKind>;
}

export interface ProviderAutoUpdateOptions {
  readonly enabled: boolean;
  readonly installationGate: ProviderInstallationGate;
  readonly updaters: ReadonlyArray<ProviderUpdater>;
  readonly hasActiveWork: () => boolean;
  readonly machineHasWork?: () => Promise<boolean>;
  readonly prepareForUpdate?: (driverKind: AgentDriverKind) => Promise<void>;
  readonly onAfterUpdate?: (driverKind: AgentDriverKind) => Promise<void>;
  readonly lockDir?: string;
  readonly stateFilePath?: string;
  readonly seen?: SeenReleases;
  readonly soakMs?: number;
  readonly maxAttempts?: number;
  readonly initialDelayMs?: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly log?: GateLogFn;
}

export function normalizeVersion(version: string | undefined | null): string | undefined {
  if (!version) {
    return undefined;
  }
  const normalized = version.trim().replace(/^v/i, "");
  return normalized.length > 0 ? normalized : undefined;
}

interface ParsedSemver {
  readonly core: readonly [number, number, number];
  readonly prerelease: ReadonlyArray<string>;
}

function parseSemverVersion(version: string): ParsedSemver | undefined {
  const clean = normalizeVersion(version);
  if (!clean) {
    return undefined;
  }
  const withoutBuild = clean.split("+", 1)[0] ?? clean;
  const dashIdx = withoutBuild.indexOf("-");
  const corePart = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx);
  const prePart = dashIdx === -1 ? "" : withoutBuild.slice(dashIdx + 1);
  const coreMatch = /^(\d+)\.(\d+)\.(\d+)$/u.exec(corePart);
  if (!coreMatch) {
    return undefined;
  }
  return {
    core: [Number(coreMatch[1]), Number(coreMatch[2]), Number(coreMatch[3])],
    prerelease: prePart.length > 0 ? prePart.split(".") : [],
  };
}

/**
 * Compares two version strings using SemVer ordering when both parse as SemVer.
 * Returns >0 if `a > b`, <0 if `a < b`, 0 if equal.
 */
export function compareVersions(a: string, b: string): number {
  const normA = normalizeVersion(a) ?? "";
  const normB = normalizeVersion(b) ?? "";
  if (normA === normB) {
    return 0;
  }
  const pa = parseSemverVersion(normA);
  const pb = parseSemverVersion(normB);
  if (!pa || !pb) {
    return normA.localeCompare(normB, undefined, { numeric: true });
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! !== pb.core[i]!) {
      return pa.core[i]! - pb.core[i]!;
    }
  }
  // SemVer 2.0.0: a release without prerelease identifiers has higher precedence than a prerelease.
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) {
    return 0;
  }
  if (pa.prerelease.length === 0) {
    return 1;
  }
  if (pb.prerelease.length === 0) {
    return -1;
  }
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/u.test(idA);
    const numB = /^\d+$/u.test(idB);
    if (numA && numB) {
      return Number(idA) - Number(idB);
    }
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

/**
 * Returns true if `candidate` should be installed over `installed`:
 * - When `installed` is absent (first installation), any valid `candidate` is eligible.
 * - When `installed` is present, only a strictly newer `candidate` (`candidate > installed`)
 *   is treated as an update (preventing downgrades when a dist-tag points to an older release).
 */
export function isNewerVersion(
  installed: string | undefined | null,
  candidate: string | undefined | null,
): boolean {
  const candNorm = normalizeVersion(candidate);
  if (!candNorm) {
    return false;
  }
  const instNorm = normalizeVersion(installed);
  if (!instNorm) {
    return true;
  }
  return compareVersions(candNorm, instNorm) > 0;
}

async function readSeenReleasesSnapshot(stateFilePath: string): Promise<SeenReleases> {
  const map: SeenReleases = new Map();
  await loadSeenReleases(stateFilePath, map);
  return map;
}

async function persistSeenReleases(stateFilePath: string, seen: SeenReleases): Promise<void> {
  const dir = path.dirname(stateFilePath);
  await fs.mkdir(dir, { recursive: true });
  const serialized: Record<string, SeenReleaseEntry> = {};
  for (const [key, entry] of seen.entries()) {
    serialized[key] = entry;
  }
  const tmpPath = `${stateFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(serialized, null, 2), { mode: 0o600 });
  try {
    await fs.rename(tmpPath, stateFilePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

async function loadSeenReleases(stateFilePath: string, target: SeenReleases): Promise<void> {
  try {
    const raw = await fs.readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return;
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val !== "object" || val === null) {
        continue;
      }
      const entry = val as Partial<SeenReleaseEntry>;
      if (
        typeof entry.version === "string" &&
        entry.version.length > 0 &&
        typeof entry.installAt === "number" &&
        Number.isFinite(entry.installAt) &&
        typeof entry.attempts === "number" &&
        Number.isInteger(entry.attempts) &&
        entry.attempts >= 0
      ) {
        if (!target.has(key)) {
          target.set(key, {
            version: entry.version,
            installAt: entry.installAt,
            attempts: entry.attempts,
          });
        }
      }
    }
  } catch {
    // Missing or corrupted state file simply starts fresh.
  }
}

/**
 * Manages the cross-process work lease so sibling runners know whenever this runner has active
 * turns, even when this runner's own automatic updates are turned off.
 */
export class RunnerWorkLeaseController {
  private readonly lockDir: string;
  private readonly log?: GateLogFn;
  private desired = false;
  private closed = false;
  private lease: WorkLeaseHandle | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(options?: { readonly lockDir?: string; readonly log?: GateLogFn }) {
    this.lockDir = options?.lockDir ?? defaultLockDirectory();
    this.log = options?.log;
  }

  setActive(active: boolean): void {
    if (this.closed) {
      return;
    }
    this.desired = active;
    this.chain = this.chain.then(() => this.reconcile());
  }

  async flush(): Promise<void> {
    await this.chain;
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.desired = false;
    this.chain = this.chain.then(() => this.reconcile());
    await this.chain;
  }

  private async reconcile(): Promise<void> {
    if (this.desired && !this.lease) {
      try {
        this.lease = await acquireWorkLease(this.lockDir, { log: this.log });
      } catch (err) {
        this.log?.("warn", "Could not acquire provider work lease", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (!this.desired && this.lease) {
      const current = this.lease;
      this.lease = undefined;
      await current.release().catch(() => undefined);
    }
  }
}

/**
 * Opt-in background coordinator that periodically checks for newer provider CLI releases,
 * enforces a 24-hour soak period (`DAY_MS`), resets the soak if the latest release changes or is
 * yanked/incompatible, caps retries per release (`MAX_UPDATE_ATTEMPTS`), and installs only while
 * the runner (and any sibling runners sharing its lock directory) has no active turns.
 */
export class ProviderAutoUpdateCoordinator {
  private readonly enabled: boolean;
  private readonly installationGate: ProviderInstallationGate;
  private readonly updaters: ReadonlyArray<ProviderUpdater>;
  private readonly hasActiveWork: () => boolean;
  private readonly machineHasWorkFn: () => Promise<boolean>;
  private readonly prepareForUpdate?: (driverKind: AgentDriverKind) => Promise<void>;
  private readonly onAfterUpdate?: (driverKind: AgentDriverKind) => Promise<void>;
  private readonly lockDir: string;
  private readonly stateFilePath?: string;
  private readonly seen: SeenReleases;
  private readonly soakMs: number;
  private readonly maxAttempts: number;
  private readonly initialDelayMs: number;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly log?: GateLogFn;

  private stateLoaded = false;
  private stopped = false;
  private started = false;
  private activeSweep: Promise<SweepSummary> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly abortController = new AbortController();

  constructor(options: ProviderAutoUpdateOptions) {
    this.enabled = options.enabled;
    this.installationGate = options.installationGate;
    this.updaters = options.updaters;
    this.hasActiveWork = options.hasActiveWork;
    this.lockDir = options.lockDir ?? defaultLockDirectory();
    this.machineHasWorkFn =
      options.machineHasWork ?? (() => machineHasWork(this.lockDir, { now: options.now }));
    this.prepareForUpdate = options.prepareForUpdate;
    this.onAfterUpdate = options.onAfterUpdate;
    this.stateFilePath = options.stateFilePath;
    this.seen = options.seen ?? new Map();
    this.soakMs = options.soakMs ?? DAY_MS;
    this.maxAttempts = options.maxAttempts ?? MAX_UPDATE_ATTEMPTS;
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_AUTO_UPDATE_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log;
  }

  getSeenReleases(): SeenReleases {
    return this.seen;
  }

  start(): void {
    if (!this.enabled || this.started || this.stopped) {
      return;
    }
    this.started = true;
    this.scheduleNext(this.initialDelayMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.abortController.abort(new Error("provider auto-update coordinator stopped"));
    if (this.activeSweep) {
      await this.activeSweep.catch(() => undefined);
    }
  }

  async sweep(signal?: AbortSignal): Promise<SweepSummary> {
    if (this.activeSweep) {
      return this.activeSweep;
    }
    const combinedSignal = signal
      ? AbortSignal.any([this.abortController.signal, signal])
      : this.abortController.signal;
    const promise = this.runSweep(combinedSignal).finally(() => {
      this.activeSweep = undefined;
    });
    this.activeSweep = promise;
    return promise;
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped || !this.enabled) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped) {
        return;
      }
      void this.sweep()
        .catch((err) => {
          if (!this.stopped) {
            this.log?.("warn", "Provider auto-update sweep failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })
        .finally(() => {
          this.scheduleNext(this.intervalMs);
        });
    }, delayMs);
    this.timer.unref?.();
  }

  private async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded) {
      return;
    }
    this.stateLoaded = true;
    if (this.stateFilePath) {
      await loadSeenReleases(this.stateFilePath, this.seen);
    }
  }

  private async readSharedReleaseEntry(
    installationKey: string,
  ): Promise<SeenReleaseEntry | undefined> {
    if (!this.stateFilePath) {
      return this.seen.get(installationKey);
    }
    const fresh = await readSeenReleasesSnapshot(this.stateFilePath);
    const entry = fresh.get(installationKey);
    if (entry) {
      this.seen.set(installationKey, entry);
    } else {
      this.seen.delete(installationKey);
    }
    return entry;
  }

  /**
   * Serializes updates to the shared state file across sibling runners and merges only the target
   * `installationKey` so sweeps for other installations cannot overwrite newer release records.
   */
  private async updateSeenEntry(
    installationKey: string,
    mutator: (current: SeenReleaseEntry | undefined) => SeenReleaseEntry | undefined,
    signal?: AbortSignal,
  ): Promise<SeenReleaseEntry | undefined> {
    if (!this.stateFilePath) {
      const next = mutator(this.seen.get(installationKey));
      if (next) {
        this.seen.set(installationKey, next);
      } else {
        this.seen.delete(installationKey);
      }
      return next;
    }

    const stateFilePath = this.stateFilePath;
    const stateLockKey = `__auto_update_state__:${path.resolve(stateFilePath)}`;
    try {
      return await withMachineUpdateLock(
        stateLockKey,
        async () => {
          const fresh = await readSeenReleasesSnapshot(stateFilePath);
          const next = mutator(fresh.get(installationKey));
          if (next) {
            fresh.set(installationKey, next);
            this.seen.set(installationKey, next);
          } else {
            fresh.delete(installationKey);
            this.seen.delete(installationKey);
          }
          await persistSeenReleases(stateFilePath, fresh);
          return next;
        },
        {
          directory: this.lockDir,
          signal,
          now: this.now,
          log: this.log,
        },
      );
    } catch (err) {
      this.log?.("warn", "Could not persist provider auto-update state", {
        error: err instanceof Error ? err.message : String(err),
      });
      const fallback = mutator(this.seen.get(installationKey));
      if (fallback) {
        this.seen.set(installationKey, fallback);
      } else {
        this.seen.delete(installationKey);
      }
      return fallback;
    }
  }

  private async isEligible(signal?: AbortSignal): Promise<boolean> {
    if (!this.enabled || this.stopped || signal?.aborted) {
      return false;
    }
    if (this.hasActiveWork()) {
      return false;
    }
    try {
      if (await this.machineHasWorkFn()) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  private async runSweep(signal: AbortSignal): Promise<SweepSummary> {
    const updated: AgentDriverKind[] = [];
    const failed: AgentDriverKind[] = [];
    const skipped: AgentDriverKind[] = [];
    let checked = 0;

    if (!(await this.isEligible(signal))) {
      return { checked, updated, failed, skipped };
    }

    await this.ensureStateLoaded();

    for (const updater of this.updaters) {
      if (this.stopped || signal.aborted) {
        break;
      }

      let check: ProviderUpdateCheck;
      try {
        check = await updater.checkLatest(signal);
        checked += 1;
      } catch (err) {
        if (this.stopped || signal.aborted) {
          break;
        }
        this.log?.("warn", "Provider update version check failed", {
          driverKind: updater.driverKind,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const installedNorm = normalizeVersion(check.installedVersion);
      const latestNorm = normalizeVersion(check.latestVersion);
      const needsUpdate = Boolean(latestNorm && isNewerVersion(installedNorm, latestNorm));

      if (!check.canUpdate || !latestNorm || !needsUpdate) {
        if (!needsUpdate && this.seen.has(check.installationKey)) {
          await this.updateSeenEntry(check.installationKey, () => undefined, signal);
        }
        continue;
      }

      if (check.compatibility === "broken" || check.compatibility === "unsupported") {
        if (this.seen.has(check.installationKey)) {
          await this.updateSeenEntry(check.installationKey, () => undefined, signal);
        }
        skipped.push(updater.driverKind);
        continue;
      }

      // A newly observed release must remain the latest for `soakMs` (24h) before auto-installing.
      // Whenever the latest release changes or is pulled/re-published, its soak starts again.
      const nowMs = this.now();
      let release = await this.readSharedReleaseEntry(check.installationKey);
      if (!release || normalizeVersion(release.version) !== latestNorm) {
        release = await this.updateSeenEntry(
          check.installationKey,
          (current) =>
            current && normalizeVersion(current.version) === latestNorm
              ? current
              : {
                  version: check.latestVersion!,
                  installAt: nowMs + this.soakMs,
                  attempts: 0,
                },
          signal,
        );
      }

      if (!release || nowMs < release.installAt || release.attempts >= this.maxAttempts) {
        skipped.push(updater.driverKind);
        continue;
      }

      if (!(await this.isEligible(signal))) {
        break;
      }

      const locatedInstallation: LocatedInstallation = {
        provider: updater.driverKind,
        location: check.location ?? check.installationKey,
      };
      const lockKey = updater.lockKey ?? `${updater.driverKind}:${locatedInstallation.location}`;

      let attemptSucceeded = false;

      const canStart = async (candidateVersion: string | null): Promise<boolean> => {
        if (candidateVersion !== null) {
          const candidateNorm = normalizeVersion(candidateVersion);
          if (candidateNorm !== latestNorm) {
            // Latest changed while waiting for lock/drain: restart soak for the newer release.
            if (candidateNorm && isNewerVersion(installedNorm, candidateNorm)) {
              await this.updateSeenEntry(
                check.installationKey,
                () => ({
                  version: candidateVersion,
                  installAt: this.now() + this.soakMs,
                  attempts: 0,
                }),
                signal,
              );
            }
            return false;
          }
        }
        return this.isEligible(signal);
      };

      try {
        const result = await withMachineUpdateLock(
          lockKey,
          async (lockSignal) => {
            // Reload the authoritative release record under the machine lock so sibling runners
            // cannot bypass the shared retry budget or overwrite newer attempt counts.
            const lockedRelease = await this.readSharedReleaseEntry(check.installationKey);
            const lockedNow = this.now();
            if (
              !lockedRelease ||
              normalizeVersion(lockedRelease.version) !== latestNorm ||
              lockedNow < lockedRelease.installAt ||
              lockedRelease.attempts >= this.maxAttempts
            ) {
              return { status: "skipped" as const };
            }

            let installStarted = false;
            let installOutcome: ProviderUpdaterInstallResult | undefined;
            let installError: unknown;
            try {
              installOutcome = await this.installationGate.update(
                [updater.driverKind],
                async () => {
                  // Re-check eligibility AFTER holding the installing marker: any sibling turn that
                  // already passed admission published its exec/work lease before our marker check,
                  // so `canStart` observes it here and defers immediately without disrupting it.
                  if (!(await canStart(check.latestVersion!))) {
                    return { status: "skipped" as const };
                  }
                  await this.prepareForUpdate?.(updater.driverKind);
                  // Charge retry budget only once actual installation begins (never on lock or
                  // preparation failures).
                  installStarted = true;
                  return updater.install(check.latestVersion!, {
                    signal: lockSignal,
                    expectedInstallationKey: check.installationKey,
                    ...(check.location ? { expectedLocation: check.location } : {}),
                    canStart,
                  });
                },
                {
                  installation: locatedInstallation,
                  signal: lockSignal,
                  waitForSiblingExecutions: false,
                },
              );
            } catch (err) {
              installError = err;
            }

            // Persist the authorized attempt while still holding the machine lock so sibling
            // contenders observe the updated count immediately on lock handoff.
            const shouldRecordAttempt =
              installStarted &&
              (installError !== undefined
                ? !this.stopped && !signal.aborted
                : installOutcome?.status === "installed");
            if (shouldRecordAttempt) {
              await this.updateSeenEntry(
                check.installationKey,
                (current) => {
                  const base =
                    current && normalizeVersion(current.version) === latestNorm
                      ? current
                      : lockedRelease;
                  return {
                    version: base.version,
                    attempts: base.attempts + 1,
                    installAt: this.now() + this.soakMs,
                  };
                },
                signal,
              );
            }

            if (installError !== undefined) {
              throw installError;
            }
            return installOutcome ?? { status: "skipped" as const };
          },
          {
            directory: this.lockDir,
            signal,
            now: this.now,
            log: this.log,
          },
        );

        if (result.status === "skipped") {
          skipped.push(updater.driverKind);
        } else {
          attemptSucceeded = true;
        }
      } catch (err) {
        if (this.stopped || signal.aborted) {
          break;
        }
        failed.push(updater.driverKind);
        this.log?.("warn", "Provider auto-update installation failed", {
          driverKind: updater.driverKind,
          targetVersion: check.latestVersion,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (attemptSucceeded) {
        updated.push(updater.driverKind);
        this.log?.("info", "Provider CLI auto-updated", {
          driverKind: updater.driverKind,
          version: check.latestVersion,
        });
        if (this.onAfterUpdate) {
          try {
            await this.onAfterUpdate(updater.driverKind);
          } catch (err) {
            this.log?.("warn", "Post-update provider probe failed", {
              driverKind: updater.driverKind,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }

    return { checked, updated, failed, skipped };
  }
}

// ---------------------------------------------------------------------------
// Built-in provider updaters (Antigravity managed CLI + writable npm CLIs)
// ---------------------------------------------------------------------------

export interface AntigravityUpdaterOptions {
  readonly installer: ManagedCliInstaller;
  readonly target: string;
  readonly channel: "pinned" | "latest";
  readonly resolveLatestAsset: (
    target: string,
    signal?: AbortSignal,
  ) => Promise<CliReleaseAsset | undefined>;
  readonly isSupportedVersion: (version: string | undefined) => boolean;
}

export function createAntigravityUpdater(options: AntigravityUpdaterOptions): ProviderUpdater {
  const location = options.installer.toolDirectory();
  const installationKey = `antigravity:${location}`;

  return {
    driverKind: "antigravity",
    lockKey: installationKey,

    async checkLatest(signal?: AbortSignal): Promise<ProviderUpdateCheck> {
      const installedVersion = await options.installer.currentVersion();
      if (options.channel !== "latest") {
        return {
          installationKey,
          ...(installedVersion ? { installedVersion } : {}),
          canUpdate: false,
          location,
        };
      }
      const asset = await options.resolveLatestAsset(options.target, signal);
      if (!asset) {
        return {
          installationKey,
          ...(installedVersion ? { installedVersion } : {}),
          canUpdate: false,
          location,
        };
      }
      const compatibility: ProviderCompatibilityStatus = options.isSupportedVersion(asset.version)
        ? "supported"
        : "unsupported";
      return {
        installationKey,
        ...(installedVersion ? { installedVersion } : {}),
        latestVersion: asset.version,
        canUpdate: true,
        compatibility,
        location,
      };
    },

    async install(
      targetVersion: string,
      ctx: ProviderUpdaterInstallContext,
    ): Promise<ProviderUpdaterInstallResult> {
      const freshAsset = await options.resolveLatestAsset(options.target, ctx.signal);
      if (!freshAsset) {
        return { status: "skipped", message: "No Antigravity release asset available" };
      }
      if (!options.isSupportedVersion(freshAsset.version)) {
        return { status: "skipped", message: `Unsupported Antigravity version ${freshAsset.version}` };
      }
      if (!(await ctx.canStart(freshAsset.version))) {
        return { status: "skipped" };
      }
      if (normalizeVersion(freshAsset.version) !== normalizeVersion(targetVersion)) {
        return { status: "skipped" };
      }
      const currentInstalled = await options.installer.currentVersion();
      if (!isNewerVersion(currentInstalled, freshAsset.version)) {
        return { status: "skipped", message: "Installed Antigravity version is already current or newer" };
      }
      await options.installer.ensure(freshAsset, ctx.signal);
      return { status: "installed" };
    },
  };
}

export interface NpmCliUpdaterOptions {
  readonly driverKind: AgentDriverKind;
  readonly packageName: string;
  readonly binaryPath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly runCommand?: (
    command: string,
    args: ReadonlyArray<string>,
    opts: { readonly signal?: AbortSignal; readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv },
  ) => Promise<{ readonly stdout: string; readonly stderr: string }>;
  readonly getInstalledVersion?: (prefix: string) => Promise<string | undefined>;
  readonly isSupportedVersion?: (version: string | undefined) => boolean;
}

const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/u;

export function resolveExecutableOnPath(
  binaryPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const trimmed = binaryPath.trim();
  if (!trimmed) {
    return undefined;
  }
  if (path.isAbsolute(trimmed) || trimmed.includes(path.sep) || trimmed.includes("/")) {
    try {
      return fsSync.realpathSync(trimmed);
    } catch {
      return fsSync.existsSync(trimmed) ? path.resolve(trimmed) : undefined;
    }
  }
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, trimmed);
    try {
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
      try {
        return fsSync.realpathSync(candidate);
      } catch {
        return path.resolve(candidate);
      }
    } catch {
      // continue searching PATH
    }
  }
  return undefined;
}

function packageOwnsExecutable(pkgDir: string, resolvedExecutable: string): boolean {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  let parsed: { bin?: unknown };
  try {
    parsed = JSON.parse(fsSync.readFileSync(pkgJsonPath, "utf8")) as { bin?: unknown };
  } catch {
    return false;
  }
  const binTargets: string[] = [];
  if (typeof parsed.bin === "string" && parsed.bin.trim().length > 0) {
    binTargets.push(parsed.bin.trim());
  } else if (parsed.bin && typeof parsed.bin === "object" && !Array.isArray(parsed.bin)) {
    for (const val of Object.values(parsed.bin as Record<string, unknown>)) {
      if (typeof val === "string" && val.trim().length > 0) {
        binTargets.push(val.trim());
      }
    }
  }
  if (binTargets.length === 0) {
    return false;
  }
  let normalizedExe = path.resolve(resolvedExecutable);
  try {
    normalizedExe = fsSync.realpathSync(normalizedExe);
  } catch {
    // keep resolved path
  }
  for (const relTarget of binTargets) {
    let candidate = path.resolve(pkgDir, relTarget);
    try {
      candidate = fsSync.realpathSync(candidate);
    } catch {
      // keep resolved path
    }
    if (candidate === normalizedExe) {
      return true;
    }
  }
  return false;
}

/**
 * Given a resolved executable path inside an npm prefix (e.g. `<prefix>/node_modules/<pkg>/...`
 * or `<prefix>/lib/node_modules/<pkg>/...`), returns the enclosing npm prefix directory ONLY if
 * `<pkg>/package.json`'s declared `bin` entry resolves to `resolvedExecutable`.
 */
export function inferNpmPrefix(
  resolvedExecutable: string,
  packageName: string,
): { readonly prefix: string; readonly globalStyle: boolean } | undefined {
  const normalized = path.resolve(resolvedExecutable);
  const pkgSegments = packageName.split("/");

  // Walk upwards looking for `<parent>/node_modules/<packageName>` whose `bin` owns the executable.
  let cursor = path.dirname(normalized);
  for (let depth = 0; depth < 12; depth += 1) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    const pkgDir = path.join(cursor, "node_modules", ...pkgSegments);
    if (packageOwnsExecutable(pkgDir, normalized)) {
      // Distinguish `<prefix>/lib/node_modules/<pkg>` (npm -g prefix) from `<prefix>/node_modules/<pkg>` (npm --prefix)
      if (path.basename(cursor) === "lib") {
        return { prefix: path.dirname(cursor), globalStyle: true };
      }
      return { prefix: cursor, globalStyle: false };
    }
    cursor = parent;
  }
  return undefined;
}

async function isDirectoryWritable(dirPath: string): Promise<boolean> {
  try {
    await fs.access(dirPath, fsSync.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function readNpmPackageVersion(
  prefix: string,
  packageName: string,
  globalStyle: boolean,
): Promise<string | undefined> {
  const pkgJsonPath = globalStyle
    ? path.join(prefix, "lib", "node_modules", ...packageName.split("/"), "package.json")
    : path.join(prefix, "node_modules", ...packageName.split("/"), "package.json");
  try {
    const raw = await fs.readFile(pkgJsonPath, "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

async function fetchNpmLatestVersion(
  packageName: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const timeoutSignal = AbortSignal.timeout(NPM_REGISTRY_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const encoded = packageName
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  const res = await fetchImpl(`https://registry.npmjs.org/${encoded}/latest`, {
    headers: { accept: "application/json" },
    signal: combinedSignal,
  });
  if (!res.ok) {
    throw new Error(`npm registry returned HTTP ${res.status} for ${packageName}`);
  }
  const body = (await res.json()) as { version?: unknown };
  return typeof body.version === "string" && SAFE_VERSION_RE.test(body.version)
    ? body.version
    : undefined;
}

async function defaultRunCommand(
  command: string,
  args: ReadonlyArray<string>,
  opts: { readonly signal?: AbortSignal; readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const res = await execFileAsync(command, [...args], {
    timeout: opts.timeoutMs,
    signal: opts.signal,
    env: opts.env,
    maxBuffer: 2 * 1024 * 1024,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

/**
 * Extensible npm CLI updater for `codex` (`@openai/codex`), `opencode` (`opencode-ai`), and
 * `claude` (`@anthropic-ai/claude-code`). Automatically disables itself (`canUpdate: false`)
 * when the CLI lives in a read-only container layer (such as root-owned `/opt/harness-clis` or
 * the bundled Claude Agent SDK binary) so immutable container images never spam failed updates.
 */
export function createNpmCliUpdater(options: NpmCliUpdaterOptions): ProviderUpdater {
  const fetchImpl = options.fetchImpl ?? fetch;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const env = options.env ?? process.env;

  const inspectTarget = async () => {
    const resolved = resolveExecutableOnPath(options.binaryPath, env);
    if (!resolved) {
      return undefined;
    }
    const npmInfo = inferNpmPrefix(resolved, options.packageName);
    if (!npmInfo) {
      return undefined;
    }
    const nodeModulesDir = npmInfo.globalStyle
      ? path.join(npmInfo.prefix, "lib", "node_modules")
      : path.join(npmInfo.prefix, "node_modules");
    const writable =
      (await isDirectoryWritable(npmInfo.prefix)) && (await isDirectoryWritable(nodeModulesDir));
    return {
      resolved,
      prefix: npmInfo.prefix,
      globalStyle: npmInfo.globalStyle,
      writable,
    };
  };

  return {
    driverKind: options.driverKind,

    async checkLatest(signal?: AbortSignal): Promise<ProviderUpdateCheck> {
      const target = await inspectTarget();
      if (!target || !target.writable) {
        return {
          installationKey: `${options.driverKind}:${target?.resolved ?? options.binaryPath}`,
          canUpdate: false,
          ...(target?.resolved ? { location: target.resolved } : {}),
        };
      }

      const installedVersion = options.getInstalledVersion
        ? await options.getInstalledVersion(target.prefix)
        : await readNpmPackageVersion(target.prefix, options.packageName, target.globalStyle);

      const latestVersion = await fetchNpmLatestVersion(options.packageName, fetchImpl, signal);
      const compatibility: ProviderCompatibilityStatus | undefined =
        latestVersion && options.isSupportedVersion
          ? options.isSupportedVersion(latestVersion)
            ? "supported"
            : "unsupported"
          : undefined;

      return {
        installationKey: `${options.driverKind}:${target.prefix}:${options.packageName}`,
        ...(installedVersion ? { installedVersion } : {}),
        ...(latestVersion ? { latestVersion } : {}),
        canUpdate: Boolean(latestVersion),
        ...(compatibility ? { compatibility } : {}),
        location: target.resolved,
      };
    },

    async install(
      targetVersion: string,
      ctx: ProviderUpdaterInstallContext,
    ): Promise<ProviderUpdaterInstallResult> {
      const cleanVersion = normalizeVersion(targetVersion);
      if (!cleanVersion || !SAFE_VERSION_RE.test(cleanVersion)) {
        throw new Error(`Invalid target version "${targetVersion}" for ${options.packageName}`);
      }
      const target = await inspectTarget();
      if (!target || !target.writable) {
        return { status: "skipped", message: "CLI installation prefix is not writable" };
      }
      const currentInstallationKey = `${options.driverKind}:${target.prefix}:${options.packageName}`;
      if (
        (ctx.expectedInstallationKey && currentInstallationKey !== ctx.expectedInstallationKey) ||
        (ctx.expectedLocation && target.resolved !== ctx.expectedLocation)
      ) {
        return {
          status: "skipped",
          message: "CLI installation prefix changed while waiting to update",
        };
      }
      // Repeat version comparison under the lock against the currently installed version.
      const currentInstalled = options.getInstalledVersion
        ? await options.getInstalledVersion(target.prefix)
        : await readNpmPackageVersion(target.prefix, options.packageName, target.globalStyle);
      if (!isNewerVersion(currentInstalled, cleanVersion)) {
        return {
          status: "skipped",
          message: "Installed CLI version is already current or newer than target",
        };
      }
      if (!(await ctx.canStart(cleanVersion))) {
        return { status: "skipped" };
      }

      // Pin the exact soaked version so a brand-new unsoaked release cannot sneak in during install.
      const spec = `${options.packageName}@${cleanVersion}`;
      const args = target.globalStyle
        ? ["install", "--global", "--prefix", target.prefix, "--no-audit", "--no-fund", spec]
        : [
            "install",
            "--prefix",
            target.prefix,
            "--no-save",
            "--no-audit",
            "--no-fund",
            spec,
          ];
      await runCommand("npm", args, {
        signal: ctx.signal,
        timeoutMs: NPM_INSTALL_TIMEOUT_MS,
        env,
      });
      return { status: "installed" };
    },
  };
}
