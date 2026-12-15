// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as crypto from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;
const DEFAULT_MARKER_POLL_INTERVAL_MS = 1_000;
const DEFAULT_INSTALLING_STALE_MS = 20_000;
const DEFAULT_INSTALLING_HEARTBEAT_MS = 5_000;
const DEFAULT_WORK_LEASE_STALE_MS = 60_000;
const DEFAULT_WORK_LEASE_HEARTBEAT_MS = 10_000;
const DEFAULT_UPDATE_LOCK_STALE_MS = 60_000;
const DEFAULT_UPDATE_LOCK_HEARTBEAT_MS = 10_000;
const DEFAULT_UPDATE_LOCK_POLL_MS = 500;
const RECLAIM_GUARD_STALE_MS = 60_000;
const MAX_RECLAIM_GENERATIONS = 64;

const INSTALLING_PREFIX = "installing-";
const EXEC_LEASE_PREFIX = "exec-";
const WORK_LEASE_PREFIX = "work-";
const UPDATE_LOCK_PREFIX = "update-";
const RECLAIM_GUARD_PREFIX = ".lock.reclaim.";

export type GateLogFn = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
  meta?: Record<string, unknown>,
) => void;

/** One driver's CLI at one location; a `null` location matches the driver's CLI anywhere. */
export interface Installation {
  readonly provider: string;
  readonly location: string | null;
}

/** An installation an update replaces, which always has a location. */
export type LocatedInstallation = Installation & { readonly location: string };

/**
 * Coordinates installations and turn executions across runner processes on the same host/volume.
 * `holdExecution` / `hasActiveExecutions` close the cross-process Dekker window between checking
 * `isInstalling` and admitting a turn: a turn publishes its execution lease before re-checking
 * `isInstalling`, and an updater publishes `hold` before checking/draining active executions.
 */
export interface InstallingMarker {
  readonly isInstalling: (installation: Installation) => Promise<boolean>;
  readonly hold: (installation: LocatedInstallation) => Promise<() => Promise<void>>;
  readonly holdExecution?: (installation: Installation) => Promise<() => Promise<void>>;
  readonly hasActiveExecutions?: (installation: Installation) => Promise<boolean>;
}

/** Optional idle-releasable session handle tracked while a gate permit is held. */
export interface GateSession {
  readonly requestIdleRelease: () => void;
  readonly closed: Promise<void>;
}

export interface ExecutePermitOptions {
  readonly signal?: AbortSignal;
  readonly session?: GateSession;
}

export interface GateUpdateOptions {
  readonly installation?: LocatedInstallation | null;
  readonly signal?: AbortSignal;
  readonly beforeInstall?: () => Promise<void>;
  /**
   * When true (default), `update()` waits for any already-admitted sibling-process executions
   * for the same installation to finish after publishing the installing marker.
   * Set to false when the caller checks `machineHasWork` itself and prefers to defer immediately.
   */
  readonly waitForSiblingExecutions?: boolean;
}

export interface ProviderInstallationGateOptions {
  readonly marker?: InstallingMarker;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface FileLockOptions {
  readonly staleMs?: number;
  readonly heartbeatMs?: number;
  readonly now?: () => number;
  readonly hostname?: string;
  readonly log?: GateLogFn;
}

interface SemaphoreWaiter {
  readonly permits: number;
  readonly resolve: (release: () => void) => void;
  readonly reject: (err: unknown) => void;
  cleanup?: () => void;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted");
  err.name = "AbortError";
  return err;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * FIFO async semaphore supporting multi-permit acquisition and AbortSignal cancellation.
 */
export class AsyncSemaphore {
  private available: number;
  private readonly maxPermits: number;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) {
      throw new Error(`AsyncSemaphore permits must be a positive integer, got ${permits}`);
    }
    this.available = permits;
    this.maxPermits = permits;
  }

  availablePermits(): number {
    return this.available;
  }

  acquire(permits = 1, signal?: AbortSignal): Promise<() => void> {
    if (!Number.isInteger(permits) || permits < 1 || permits > this.maxPermits) {
      return Promise.reject(
        new Error(`Requested permits (${permits}) must be between 1 and ${this.maxPermits}`),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(abortError(signal));
    }

    if (this.waiters.length === 0 && this.available >= permits) {
      this.available -= permits;
      return Promise.resolve(this.makeRelease(permits));
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = { permits, resolve, reject };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
            this.drain();
            reject(abortError(signal));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.waiters.push(waiter);
    });
  }

  async withPermits<T>(permits: number, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(permits, signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private makeRelease(permits: number): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.available = Math.min(this.maxPermits, this.available + permits);
      this.drain();
    };
  }

  private drain(): void {
    while (this.waiters.length > 0) {
      const head = this.waiters[0]!;
      if (this.available < head.permits) {
        return;
      }
      this.waiters.shift();
      head.cleanup?.();
      this.available -= head.permits;
      head.resolve(this.makeRelease(head.permits));
    }
  }
}

interface InstanceGate {
  readonly turnstile: AsyncSemaphore;
  readonly room: AsyncSemaphore;
  readonly sessions: Set<GateSession>;
  updatingCount: number;
}

export const NOOP_INSTALLING_MARKER: InstallingMarker = {
  isInstalling: async () => false,
  hold: async () => async () => {},
};

/**
 * Coordinates concurrent provider turns and CLI binary updates:
 * - Normal turn executions acquire a shared permit from `room` after passing through `turnstile`,
 *   publish cross-process execution visibility, and verify no sibling installing marker is held
 *   (retrying cleanly if a sibling update raced into publication).
 * - Updates hold `turnstile` (blocking new local executions from overtaking), drain all permits
 *   from `room`, release idle sessions, hold the cross-process installing marker, drain/verify
 *   sibling executions, run `beforeInstall` and the update callback, and release everything cleanly.
 */
export class ProviderInstallationGate {
  private readonly gates = new Map<string, InstanceGate>();
  private readonly marker: InstallingMarker;
  private readonly pollIntervalMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private resolveInstallation: (key: string) => Promise<Installation | null> | Installation | null =
    () => null;

  constructor(options?: ProviderInstallationGateOptions) {
    this.marker = options?.marker ?? NOOP_INSTALLING_MARKER;
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_MARKER_POLL_INTERVAL_MS;
    this.sleepFn = options?.sleep ?? abortableSleep;
  }

  setInstallationResolver(
    resolver: (key: string) => Promise<Installation | null> | Installation | null,
  ): void {
    this.resolveInstallation = resolver;
  }

  isUpdating(key: string): boolean {
    const gate = this.gates.get(key);
    return gate !== undefined && gate.updatingCount > 0;
  }

  hasActivePermits(key: string): boolean {
    const gate = this.gates.get(key);
    return gate !== undefined && gate.room.availablePermits() < ROOM_PERMITS;
  }

  /**
   * Acquires a shared execution permit for `key`. Suitable for long-lived turns whose lifecycle
   * spans multiple async callbacks (call the returned release function when the turn settles).
   */
  async acquireExecutionPermit(
    key: string,
    opts?: ExecutePermitOptions,
  ): Promise<() => Promise<void>> {
    const signal = opts?.signal;
    const gate = this.gateFor(key);

    for (;;) {
      if (signal?.aborted) {
        throw abortError(signal);
      }

      // Resolve fresh each iteration in case the CLI path appeared/changed after a sibling install.
      const installation = await this.resolveInstallation(key);
      if (installation !== null) {
        while (await this.marker.isInstalling(installation)) {
          await this.sleepFn(this.pollIntervalMs, signal);
        }
      }

      const releaseTurnstile = await gate.turnstile.acquire(1, signal);
      let releaseRoom: () => void;
      try {
        // Holding `turnstile` guarantees no local update currently holds `room`.
        releaseRoom = await gate.room.acquire(1, signal);
      } finally {
        releaseTurnstile();
      }

      let releaseExecLease: (() => Promise<void>) | undefined;
      try {
        // Publish cross-process execution visibility BEFORE re-checking the installing marker
        // (Dekker protocol): either our lease is visible before a sibling updater checks active
        // executions, or the sibling's installing marker is visible to our re-check below.
        if (installation !== null && this.marker.holdExecution) {
          releaseExecLease = await this.marker.holdExecution(installation);
        }
        if (installation !== null && (await this.marker.isInstalling(installation))) {
          // A sibling runner published its installing marker while we were taking admission.
          // Relinquish both local room and cross-process lease so we never overlap with install.
          if (releaseExecLease) {
            await releaseExecLease().catch(() => undefined);
          }
          releaseRoom();
          await this.sleepFn(this.pollIntervalMs, signal);
          continue;
        }
      } catch (err) {
        if (releaseExecLease) {
          await releaseExecLease().catch(() => undefined);
        }
        releaseRoom();
        throw err;
      }

      const session = opts?.session;
      if (session) {
        gate.sessions.add(session);
        void session.closed.finally(() => {
          gate.sessions.delete(session);
        });
      }

      let released = false;
      let releasePromise: Promise<void> | undefined;
      return () => {
        if (released) {
          return releasePromise ?? Promise.resolve();
        }
        released = true;
        releaseRoom();
        releasePromise = releaseExecLease
          ? releaseExecLease().catch(() => undefined)
          : Promise.resolve();
        return releasePromise;
      };
    }
  }

  /**
   * Non-blocking execution permit attempt for probes: returns `undefined` immediately if a local
   * or cross-process update currently owns admission, otherwise returns a release callback that
   * holds a shared room permit (and cross-process execution lease) until the probe finishes.
   */
  async tryAcquireExecutionPermit(key: string): Promise<(() => Promise<void>) | undefined> {
    const gate = this.gateFor(key);
    if (gate.updatingCount > 0 || gate.turnstile.availablePermits() === 0) {
      return undefined;
    }

    const installation = await this.resolveInstallation(key);
    if (installation !== null && (await this.marker.isInstalling(installation))) {
      return undefined;
    }

    if (gate.updatingCount > 0 || gate.turnstile.availablePermits() === 0) {
      return undefined;
    }

    const releaseTurnstile = await gate.turnstile.acquire(1);
    let releaseRoom: () => void;
    try {
      if (gate.updatingCount > 0) {
        return undefined;
      }
      releaseRoom = await gate.room.acquire(1);
    } finally {
      releaseTurnstile();
    }

    let releaseExecLease: (() => Promise<void>) | undefined;
    try {
      if (installation !== null && this.marker.holdExecution) {
        releaseExecLease = await this.marker.holdExecution(installation);
      }
      if (installation !== null && (await this.marker.isInstalling(installation))) {
        if (releaseExecLease) {
          await releaseExecLease().catch(() => undefined);
        }
        releaseRoom();
        return undefined;
      }
    } catch {
      if (releaseExecLease) {
        await releaseExecLease().catch(() => undefined);
      }
      releaseRoom();
      return undefined;
    }

    let released = false;
    let releasePromise: Promise<void> | undefined;
    return () => {
      if (released) {
        return releasePromise ?? Promise.resolve();
      }
      released = true;
      releaseRoom();
      releasePromise = releaseExecLease
        ? releaseExecLease().catch(() => undefined)
        : Promise.resolve();
      return releasePromise;
    };
  }

  /**
   * Runs `fn` once no update of `key`'s installation is running or waiting.
   */
  async execute<T>(
    key: string,
    fn: () => Promise<T>,
    opts?: ExecutePermitOptions,
  ): Promise<T> {
    const release = await this.acquireExecutionPermit(key, opts);
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  /**
   * Runs an installation update after draining all in-flight executions for `keys`, blocking
   * new executions from overtaking, and holding the cross-process installing marker during install.
   */
  async update<T>(
    keys: ReadonlyArray<string>,
    fn: () => Promise<T>,
    opts?: GateUpdateOptions,
  ): Promise<T> {
    const signal = opts?.signal;
    // Stable lexicographical order prevents deadlocks when two updates share keys.
    const sortedKeys = [...new Set(keys)].sort();
    const instanceGates = sortedKeys.map((key) => this.gateFor(key));

    const turnstileReleases: Array<() => void> = [];
    const roomReleases: Array<() => void> = [];
    let markedUpdating = false;
    let releaseMarker: (() => Promise<void>) | undefined;

    try {
      for (const gate of instanceGates) {
        turnstileReleases.push(await gate.turnstile.acquire(1, signal));
      }

      for (const gate of instanceGates) {
        gate.updatingCount += 1;
      }
      markedUpdating = true;

      for (const gate of instanceGates) {
        roomReleases.push(await gate.room.acquire(ROOM_PERMITS, signal));
      }

      // No execution can register a new session while all rooms are held. Wake every idle check
      // before awaiting closure so one busy session does not delay sibling teardown.
      const sessions = instanceGates.flatMap((gate) => [...gate.sessions]);
      for (const session of sessions) {
        session.requestIdleRelease();
      }
      if (sessions.length > 0) {
        await Promise.all(sessions.map((session) => session.closed.catch(() => undefined)));
      }

      // Hold the cross-process marker only once this process's own work has drained, so sibling
      // processes wait for the install itself rather than our local drain. Fails closed on error.
      if (opts?.installation) {
        releaseMarker = await this.marker.hold(opts.installation);

        // Dekker counterpart: now that our installing marker is durably visible, wait for any
        // already-admitted sibling executions for this installation to finish (unless the caller
        // opts to check sibling work itself and defer immediately).
        if (opts.waitForSiblingExecutions !== false && this.marker.hasActiveExecutions) {
          while (await this.marker.hasActiveExecutions(opts.installation)) {
            await this.sleepFn(this.pollIntervalMs, signal);
          }
        }
      }

      if (opts?.beforeInstall) {
        await opts.beforeInstall();
      }

      return await fn();
    } finally {
      if (releaseMarker) {
        await releaseMarker().catch(() => undefined);
      }
      for (let i = roomReleases.length - 1; i >= 0; i -= 1) {
        roomReleases[i]!();
      }
      if (markedUpdating) {
        for (const gate of instanceGates) {
          gate.updatingCount = Math.max(0, gate.updatingCount - 1);
        }
      }
      for (let i = turnstileReleases.length - 1; i >= 0; i -= 1) {
        turnstileReleases[i]!();
      }
    }
  }

  private gateFor(key: string): InstanceGate {
    let gate = this.gates.get(key);
    if (!gate) {
      gate = {
        turnstile: new AsyncSemaphore(1),
        room: new AsyncSemaphore(ROOM_PERMITS),
        sessions: new Set<GateSession>(),
        updatingCount: 0,
      };
      this.gates.set(key, gate);
    }
    return gate;
  }
}

// ---------------------------------------------------------------------------
// Cross-process filesystem markers, work leases, and exclusive update locks
// ---------------------------------------------------------------------------

interface LockRecord {
  readonly token: string;
  readonly pid: number;
  readonly hostname: string;
  readonly startedAt: number;
  readonly provider?: string;
  readonly location?: string | null;
}

const activeLocalTokens = new Set<string>();

function hashKey(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function defaultLockDirectory(): string {
  return path.join(os.tmpdir(), "bettermost-provider-updates");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseLockRecord(raw: string): LockRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LockRecord>;
    if (
      typeof parsed.token !== "string" ||
      parsed.token.length === 0 ||
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.hostname !== "string" ||
      parsed.hostname.length === 0 ||
      typeof parsed.startedAt !== "number" ||
      !Number.isFinite(parsed.startedAt)
    ) {
      return undefined;
    }
    return {
      token: parsed.token,
      pid: parsed.pid,
      hostname: parsed.hostname,
      startedAt: parsed.startedAt,
      ...(typeof parsed.provider === "string" ? { provider: parsed.provider } : {}),
      ...(parsed.location === null || typeof parsed.location === "string"
        ? { location: parsed.location }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Determines whether a lock record is still owned by a live process.
 * - On the same host: NEVER treats heartbeat expiry as proof that an owner stopped; ownership
 *   remains live until the process exits (or this process releases its token).
 * - Across different hosts sharing a volume/PVC: relies on FD-updated mtime freshness within
 *   `staleMs`, while the remote owner self-aborts its `lockSignal` before `staleMs` elapses.
 */
function isLockRecordLive(
  raw: string,
  mtimeMs: number,
  staleMs: number,
  nowMs: number,
  currentHostname: string,
): boolean {
  const parsed = parseLockRecord(raw);
  if (!parsed) {
    return false;
  }
  if (parsed.hostname === currentHostname) {
    if (parsed.pid === process.pid) {
      return activeLocalTokens.has(parsed.token);
    }
    return isPidAlive(parsed.pid);
  }
  // Different host sharing a network volume/PVC: rely on FD-updated mtime freshness.
  return nowMs - mtimeMs < staleMs;
}

async function publishExclusiveFile(
  targetPath: string,
  content: string,
): Promise<{ readonly dev: number; readonly ino: number } | undefined> {
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, content, { mode: 0o600 });
  try {
    const st = await fs.lstat(tmpPath);
    await fs.link(tmpPath, targetPath);
    return { dev: st.dev, ino: st.ino };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return undefined;
    }
    throw err;
  } finally {
    await fs.unlink(tmpPath).catch(() => undefined);
  }
}

function lockGuardIdentity(dev: number, ino: number, raw: string): string {
  const contentHash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
  return `${dev}-${ino}-${contentHash}`;
}

/**
 * Ownership-safe lock removal (adapted from cliInstaller.ts): serializes stale-lock reclamation
 * and owner release on append-only per-lock-instance generation guards published via atomic
 * `link(2)`. Verifies `(dev, ino, raw)` and `predicate` while holding the guard so two concurrent
 * contenders can never unlink a successor's lock.
 */
async function unlinkLockIfMatches(
  directory: string,
  lockPath: string,
  expectedDev: number,
  expectedIno: number,
  expectedRaw: string,
  predicate: (raw: string, mtimeMs: number) => boolean,
  nowFn: () => number,
  currentHostname: string,
): Promise<boolean> {
  const guardBase = path.join(
    directory,
    `${RECLAIM_GUARD_PREFIX}${lockGuardIdentity(expectedDev, expectedIno, expectedRaw)}`,
  );
  let guard: { readonly dev: number; readonly ino: number } | undefined;
  let guardPath = "";
  let guardToken = "";

  for (let gen = 0; gen < MAX_RECLAIM_GENERATIONS; gen += 1) {
    const candidatePath = `${guardBase}.${gen}`;
    const candidateToken = crypto.randomUUID();
    const guardPayload = JSON.stringify({
      token: candidateToken,
      pid: process.pid,
      hostname: currentHostname,
      startedAt: nowFn(),
    } satisfies LockRecord);

    activeLocalTokens.add(candidateToken);
    let published: { readonly dev: number; readonly ino: number } | undefined;
    try {
      published = await publishExclusiveFile(candidatePath, guardPayload);
    } catch (err) {
      activeLocalTokens.delete(candidateToken);
      throw err;
    }
    if (published) {
      guard = published;
      guardPath = candidatePath;
      guardToken = candidateToken;
      break;
    }
    activeLocalTokens.delete(candidateToken);

    let existingStat: { readonly mtimeMs: number };
    let existingRaw: string;
    try {
      existingStat = await fs.lstat(candidatePath);
      existingRaw = await fs.readFile(candidatePath, "utf8");
    } catch (readErr) {
      if ((readErr as NodeJS.ErrnoException).code === "ENOENT") {
        gen -= 1;
        continue;
      }
      return false;
    }
    if (
      isLockRecordLive(
        existingRaw,
        existingStat.mtimeMs,
        RECLAIM_GUARD_STALE_MS,
        nowFn(),
        currentHostname,
      )
    ) {
      // Another live process currently owns this guard generation for the same lock instance.
      return false;
    }
    // Confirmed stale guard; advance to `gen + 1` without unlinking `gen`.
  }

  if (!guard) {
    return false;
  }

  try {
    // Reject acquisition if any higher generation for the same lock instance is currently live
    // (defends against any external removal of a stale lower generation while a higher one runs).
    const entries = await fs.readdir(directory).catch(() => [] as string[]);
    const identityPrefix = `${RECLAIM_GUARD_PREFIX}${lockGuardIdentity(expectedDev, expectedIno, expectedRaw)}.`;
    for (const name of entries) {
      if (!name.startsWith(identityPrefix) || name.endsWith(".tmp")) {
        continue;
      }
      const suffix = name.slice(identityPrefix.length);
      const otherGen = Number(suffix);
      if (!Number.isInteger(otherGen) || otherGen <= Number(guardPath.slice(guardBase.length + 1))) {
        continue;
      }
      const otherPath = path.join(directory, name);
      try {
        const otherStat = await fs.lstat(otherPath);
        const otherRaw = await fs.readFile(otherPath, "utf8");
        if (
          isLockRecordLive(
            otherRaw,
            otherStat.mtimeMs,
            RECLAIM_GUARD_STALE_MS,
            nowFn(),
            currentHostname,
          )
        ) {
          return false;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          return false;
        }
      }
    }

    const cur = await fs.lstat(lockPath).catch(() => undefined);
    if (!cur || cur.dev !== expectedDev || cur.ino !== expectedIno) {
      return false;
    }
    const curRaw = await fs.readFile(lockPath, "utf8").catch(() => undefined);
    if (curRaw === undefined || curRaw !== expectedRaw || !predicate(curRaw, cur.mtimeMs)) {
      return false;
    }
    await fs.unlink(lockPath).catch(() => undefined);
    return true;
  } finally {
    activeLocalTokens.delete(guardToken);
    const curGuard = await fs.lstat(guardPath).catch(() => undefined);
    if (curGuard && curGuard.dev === guard.dev && curGuard.ino === guard.ino) {
      await fs.unlink(guardPath).catch(() => undefined);
    }
  }
}

async function pruneStaleReclaimGuards(
  directory: string,
  nowMs: number,
  currentHostname: string,
): Promise<void> {
  const entries = await fs.readdir(directory).catch(() => [] as string[]);
  // Group guards by lock-instance identity so we NEVER prune a stale lower generation while a
  // higher generation for the same lock instance is still live (or unreadable).
  const byIdentity = new Map<string, string[]>();
  for (const name of entries) {
    if (!name.startsWith(RECLAIM_GUARD_PREFIX) || name.endsWith(".tmp")) {
      continue;
    }
    const lastDot = name.lastIndexOf(".");
    if (lastDot <= RECLAIM_GUARD_PREFIX.length) {
      continue;
    }
    const identity = name.slice(RECLAIM_GUARD_PREFIX.length, lastDot);
    let group = byIdentity.get(identity);
    if (!group) {
      group = [];
      byIdentity.set(identity, group);
    }
    group.push(name);
  }

  for (const group of byIdentity.values()) {
    const staleFiles: string[] = [];
    let anyLiveOrUnknown = false;
    for (const name of group) {
      const fullPath = path.join(directory, name);
      try {
        const st = await fs.lstat(fullPath);
        const raw = await fs.readFile(fullPath, "utf8");
        if (isLockRecordLive(raw, st.mtimeMs, RECLAIM_GUARD_STALE_MS, nowMs, currentHostname)) {
          anyLiveOrUnknown = true;
          break;
        }
        staleFiles.push(fullPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          anyLiveOrUnknown = true;
          break;
        }
      }
    }
    if (anyLiveOrUnknown) {
      continue;
    }
    for (const fullPath of staleFiles) {
      await fs.unlink(fullPath).catch(() => undefined);
    }
  }
}

interface HeldFileLease {
  readonly dev: number;
  readonly ino: number;
  readonly raw: string;
  readonly token: string;
  readonly lostSignal: AbortSignal;
  readonly release: () => Promise<void>;
}

/**
 * Publishes a lock file exclusively via `link(2)` and binds heartbeat refreshes to an open file
 * descriptor (`fh.utimes`), so refreshes can NEVER rename over or alter a successor's lock file.
 * On release, drains any in-flight heartbeat before closing the fd and conditionally unlinking.
 */
async function holdExclusiveFileLease(opts: {
  readonly directory: string;
  readonly filePath: string;
  readonly payload: LockRecord;
  readonly staleMs: number;
  readonly heartbeatMs: number;
  readonly nowFn: () => number;
  readonly currentHostname: string;
}): Promise<HeldFileLease | undefined> {
  const raw = JSON.stringify(opts.payload);
  activeLocalTokens.add(opts.payload.token);

  let published: { readonly dev: number; readonly ino: number } | undefined;
  try {
    published = await publishExclusiveFile(opts.filePath, raw);
  } catch (err) {
    activeLocalTokens.delete(opts.payload.token);
    throw err;
  }

  if (!published) {
    activeLocalTokens.delete(opts.payload.token);
    return undefined;
  }

  let fh: FileHandle | undefined;
  try {
    fh = await fs.open(opts.filePath, "r+");
    const fdStat = await fh.stat();
    if (fdStat.dev !== published.dev || fdStat.ino !== published.ino) {
      throw new Error("Lock file inode changed immediately after publication");
    }
    // Synchronize initial mtime with nowFn (supports deterministic clocks in tests).
    const initialSec = opts.nowFn() / 1_000;
    await fh.utimes(initialSec, initialSec);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
    activeLocalTokens.delete(opts.payload.token);
    await unlinkLockIfMatches(
      opts.directory,
      opts.filePath,
      published.dev,
      published.ino,
      raw,
      (curRaw) => parseLockRecord(curRaw)?.token === opts.payload.token,
      opts.nowFn,
      opts.currentHostname,
    ).catch(() => undefined);
    throw err;
  }

  const lostController = new AbortController();
  let released = false;
  let lastHeartbeatAt = opts.nowFn();
  let pendingHeartbeat: Promise<void> = Promise.resolve();

  const timer = setInterval(() => {
    if (released || !fh) {
      return;
    }
    const currentNow = opts.nowFn();
    if (currentNow - lastHeartbeatAt >= opts.staleMs) {
      if (!lostController.signal.aborted) {
        lostController.abort(new Error("Cross-process lock lease expired before heartbeat refresh"));
      }
      return;
    }
    const handle = fh;
    const sec = currentNow / 1_000;
    pendingHeartbeat = pendingHeartbeat.then(async () => {
      if (released) {
        return;
      }
      try {
        // Bound directly to the open inode fd — never touches a successor's pathname.
        await handle.utimes(sec, sec);
        lastHeartbeatAt = opts.nowFn();
      } catch (err) {
        if (opts.nowFn() - lastHeartbeatAt >= opts.staleMs && !lostController.signal.aborted) {
          lostController.abort(
            err instanceof Error ? err : new Error("Cross-process lock heartbeat failed"),
          );
        }
      }
    });
  }, opts.heartbeatMs);
  timer.unref?.();

  const release = async () => {
    if (released) {
      return;
    }
    released = true;
    clearInterval(timer);
    // Drain any in-flight fd heartbeat before closing fd and relinquishing lock ownership.
    await pendingHeartbeat.catch(() => undefined);
    if (fh) {
      const handle = fh;
      fh = undefined;
      await handle.close().catch(() => undefined);
    }
    activeLocalTokens.delete(opts.payload.token);
    await unlinkLockIfMatches(
      opts.directory,
      opts.filePath,
      published.dev,
      published.ino,
      raw,
      (curRaw) => parseLockRecord(curRaw)?.token === opts.payload.token,
      opts.nowFn,
      opts.currentHostname,
    ).catch(() => undefined);
  };

  return {
    dev: published.dev,
    ino: published.ino,
    raw,
    token: opts.payload.token,
    lostSignal: lostController.signal,
    release,
  };
}

/**
 * Filesystem-backed InstallingMarker that publishes per-installation lock files and per-execution
 * admission leases bound to open file descriptors so sibling runner processes sharing a host or
 * PVC never overlap turns with binary replacement. Fails closed if coordination cannot be published.
 */
export function createFileInstallingMarker(
  directory = defaultLockDirectory(),
  options?: FileLockOptions,
): InstallingMarker {
  const staleMs = options?.staleMs ?? DEFAULT_INSTALLING_STALE_MS;
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_INSTALLING_HEARTBEAT_MS;
  const nowFn = options?.now ?? Date.now;
  const currentHostname = options?.hostname ?? os.hostname();
  const log = options?.log;

  const providerPrefix = (provider: string) => `${INSTALLING_PREFIX}${hashKey(provider)}-`;
  const locationPrefix = (installation: LocatedInstallation) =>
    `${providerPrefix(installation.provider)}${hashKey(installation.location)}-`;
  const execProviderPrefix = (provider: string) => `${EXEC_LEASE_PREFIX}${hashKey(provider)}-`;

  const isLiveFile = async (
    filePath: string,
    liveWindowMs: number,
    recordMatch?: (record: LockRecord) => boolean,
  ): Promise<boolean> => {
    try {
      const st = await fs.lstat(filePath);
      const raw = await fs.readFile(filePath, "utf8");
      if (!isLockRecordLive(raw, st.mtimeMs, liveWindowMs, nowFn(), currentHostname)) {
        return false;
      }
      if (!recordMatch) {
        return true;
      }
      const parsed = parseLockRecord(raw);
      return parsed !== undefined && recordMatch(parsed);
    } catch (err) {
      // Only ENOENT confirms absence; other read errors (EIO, EACCES, etc.) leave ownership unknown.
      return (err as NodeJS.ErrnoException).code !== "ENOENT";
    }
  };

  return {
    isInstalling: async (installation: Installation): Promise<boolean> => {
      let entries: string[];
      try {
        entries = await fs.readdir(directory);
      } catch (err) {
        // Missing directory means no install is running; other errors conservatively fail safe.
        return (err as NodeJS.ErrnoException).code !== "ENOENT";
      }
      const prefix =
        installation.location !== null
          ? locationPrefix({ provider: installation.provider, location: installation.location })
          : providerPrefix(installation.provider);
      const matching = entries.filter(
        (name) => name.startsWith(prefix) && name.endsWith(".lock"),
      );
      if (matching.length === 0) {
        return false;
      }
      const results = await Promise.all(
        matching.map((name) => isLiveFile(path.join(directory, name), staleMs)),
      );
      return results.includes(true);
    },

    hold: async (installation: LocatedInstallation): Promise<() => Promise<void>> => {
      const token = crypto.randomUUID();
      const filePath = path.join(directory, `${locationPrefix(installation)}${token}.lock`);
      try {
        await fs.mkdir(directory, { recursive: true });
        const held = await holdExclusiveFileLease({
          directory,
          filePath,
          payload: {
            token,
            pid: process.pid,
            hostname: currentHostname,
            startedAt: nowFn(),
            provider: installation.provider,
            location: installation.location,
          },
          staleMs,
          heartbeatMs,
          nowFn,
          currentHostname,
        });
        if (!held) {
          throw new Error(`Cross-process installing marker already exists at ${filePath}`);
        }
        return held.release;
      } catch (err) {
        // Fail closed: never allow an update to proceed without publishing its installing marker.
        log?.("warn", "Could not publish cross-process installing marker; aborting update", {
          provider: installation.provider,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },

    holdExecution: async (installation: Installation): Promise<() => Promise<void>> => {
      const token = crypto.randomUUID();
      const locHash = hashKey(installation.location ?? "*");
      const filePath = path.join(
        directory,
        `${execProviderPrefix(installation.provider)}${locHash}-${token}.lock`,
      );
      await fs.mkdir(directory, { recursive: true });
      const held = await holdExclusiveFileLease({
        directory,
        filePath,
        payload: {
          token,
          pid: process.pid,
          hostname: currentHostname,
          startedAt: nowFn(),
          provider: installation.provider,
          location: installation.location,
        },
        staleMs: DEFAULT_WORK_LEASE_STALE_MS,
        heartbeatMs: DEFAULT_WORK_LEASE_HEARTBEAT_MS,
        nowFn,
        currentHostname,
      });
      if (!held) {
        throw new Error(`Cross-process execution lease collision at ${filePath}`);
      }
      return held.release;
    },

    hasActiveExecutions: async (installation: Installation): Promise<boolean> => {
      let entries: string[];
      try {
        entries = await fs.readdir(directory);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return false;
        }
        // Fail safe: unreadable coordination directory conservatively counts as active work.
        return true;
      }
      const prefix = execProviderPrefix(installation.provider);
      const matching = entries.filter(
        (name) => name.startsWith(prefix) && name.endsWith(".lock"),
      );
      if (matching.length === 0) {
        return false;
      }
      const results = await Promise.all(
        matching.map((name) =>
          isLiveFile(
            path.join(directory, name),
            DEFAULT_WORK_LEASE_STALE_MS,
            (record) =>
              installation.location === null ||
              record.location === null ||
              record.location === undefined ||
              record.location === installation.location,
          ),
        ),
      );
      return results.includes(true);
    },
  };
}

export interface WorkLeaseHandle {
  readonly release: () => Promise<void>;
}

/**
 * Publishes an active-work lease in `directory` while this runner has live turns, so sibling
 * runners sharing the same CLI directory do not auto-update mid-turn.
 */
export async function acquireWorkLease(
  directory = defaultLockDirectory(),
  options?: FileLockOptions,
): Promise<WorkLeaseHandle> {
  const staleMs = options?.staleMs ?? DEFAULT_WORK_LEASE_STALE_MS;
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_WORK_LEASE_HEARTBEAT_MS;
  const nowFn = options?.now ?? Date.now;
  const currentHostname = options?.hostname ?? os.hostname();
  const token = crypto.randomUUID();
  const filePath = path.join(directory, `${WORK_LEASE_PREFIX}${token}.lock`);

  await fs.mkdir(directory, { recursive: true });
  const held = await holdExclusiveFileLease({
    directory,
    filePath,
    payload: {
      token,
      pid: process.pid,
      hostname: currentHostname,
      startedAt: nowFn(),
    },
    staleMs,
    heartbeatMs,
    nowFn,
    currentHostname,
  });
  if (!held) {
    throw new Error(`Work lease collision at ${filePath}`);
  }
  return { release: held.release };
}

/**
 * Returns whether any runner process sharing `directory` holds a live work lease or active
 * execution admission lease. A missing directory means no process has published work; an
 * unreadable directory or unreadable lease file conservatively counts as busy.
 */
export async function machineHasWork(
  directory = defaultLockDirectory(),
  options?: FileLockOptions,
): Promise<boolean> {
  const staleMs = options?.staleMs ?? DEFAULT_WORK_LEASE_STALE_MS;
  const nowFn = options?.now ?? Date.now;
  const currentHostname = options?.hostname ?? os.hostname();

  let entries: string[];
  try {
    entries = await fs.readdir(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    return true;
  }

  const leaseFiles = entries.filter(
    (name) =>
      (name.startsWith(WORK_LEASE_PREFIX) || name.startsWith(EXEC_LEASE_PREFIX)) &&
      name.endsWith(".lock"),
  );
  if (leaseFiles.length === 0) {
    return false;
  }

  const checks = await Promise.all(
    leaseFiles.map(async (name) => {
      const fullPath = path.join(directory, name);
      try {
        const st = await fs.lstat(fullPath);
        const raw = await fs.readFile(fullPath, "utf8");
        return isLockRecordLive(raw, st.mtimeMs, staleMs, nowFn(), currentHostname);
      } catch (err) {
        // Vanished between readdir and readFile means released; other errors count as busy.
        return (err as NodeJS.ErrnoException).code !== "ENOENT";
      }
    }),
  );
  return checks.includes(true);
}

/**
 * Serializes cross-process updates for the same `lockKey` using atomic `link(2)` publication,
 * FD-bound heartbeats (`fh.utimes`), and generation-guarded stale lock reclamation.
 * Fails closed if cross-process lock coordination cannot be established.
 */
export async function withMachineUpdateLock<T>(
  lockKey: string,
  fn: (lockSignal: AbortSignal) => Promise<T>,
  options?: FileLockOptions & {
    readonly directory?: string;
    readonly pollIntervalMs?: number;
    readonly signal?: AbortSignal;
    readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  },
): Promise<T> {
  const directory = options?.directory ?? defaultLockDirectory();
  const staleMs = options?.staleMs ?? DEFAULT_UPDATE_LOCK_STALE_MS;
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_UPDATE_LOCK_HEARTBEAT_MS;
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_UPDATE_LOCK_POLL_MS;
  const nowFn = options?.now ?? Date.now;
  const currentHostname = options?.hostname ?? os.hostname();
  const sleepFn = options?.sleep ?? abortableSleep;
  const signal = options?.signal;
  const log = options?.log;

  const lockPath = path.join(directory, `${UPDATE_LOCK_PREFIX}${hashKey(lockKey)}.lock`);

  let held: HeldFileLease | undefined;
  try {
    await fs.mkdir(directory, { recursive: true });
    for (;;) {
      if (signal?.aborted) {
        throw abortError(signal);
      }

      const token = crypto.randomUUID();
      held = await holdExclusiveFileLease({
        directory,
        filePath: lockPath,
        payload: {
          token,
          pid: process.pid,
          hostname: currentHostname,
          startedAt: nowFn(),
        },
        staleMs,
        heartbeatMs,
        nowFn,
        currentHostname,
      });

      if (held) {
        // Best-effort pruning of stale reclaim guards once we hold the lock.
        void pruneStaleReclaimGuards(directory, nowFn(), currentHostname).catch(() => undefined);
        break;
      }

      const curStat = await fs.lstat(lockPath).catch(() => undefined);
      const existingRaw = curStat ? await fs.readFile(lockPath, "utf8").catch(() => undefined) : undefined;
      if (!curStat || existingRaw === undefined) {
        continue;
      }
      if (!isLockRecordLive(existingRaw, curStat.mtimeMs, staleMs, nowFn(), currentHostname)) {
        const reclaimed = await unlinkLockIfMatches(
          directory,
          lockPath,
          curStat.dev,
          curStat.ino,
          existingRaw,
          (r, mtimeMs) => !isLockRecordLive(r, mtimeMs, staleMs, nowFn(), currentHostname),
          nowFn,
          currentHostname,
        );
        if (reclaimed) {
          continue;
        }
      }
      await sleepFn(pollIntervalMs, signal);
    }
  } catch (err) {
    if (!signal?.aborted) {
      log?.("warn", "Could not acquire cross-process provider update lock; aborting update", {
        lockKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }

  const effectiveSignal = signal ? AbortSignal.any([signal, held.lostSignal]) : held.lostSignal;
  try {
    return await fn(effectiveSignal);
  } finally {
    await held.release().catch(() => undefined);
  }
}
