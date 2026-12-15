// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as crypto from "node:crypto";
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

const INSTALLING_PREFIX = "installing-";
const WORK_LEASE_PREFIX = "work-";
const UPDATE_LOCK_PREFIX = "update-";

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

/** Tells other runner processes on this machine/volume that an installation is being replaced. */
export interface InstallingMarker {
  readonly isInstalling: (installation: Installation) => Promise<boolean>;
  readonly hold: (installation: LocatedInstallation) => Promise<() => Promise<void>>;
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
 * - Normal turn executions acquire a shared permit from `room` after passing through `turnstile`
 *   and waiting for any cross-process installing marker to clear.
 * - Updates hold `turnstile` (blocking new executions from overtaking), drain all permits from
 *   `room`, release idle sessions, hold the cross-process installing marker, run `beforeInstall`
 *   and the update callback, and release everything cleanly.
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
  async acquireExecutionPermit(key: string, opts?: ExecutePermitOptions): Promise<() => void> {
    const signal = opts?.signal;
    // Wait for cross-process marker BEFORE taking any local permit, so this process's own update
    // can still drain its in-flight work.
    const installation = await this.resolveInstallation(key);
    if (installation !== null) {
      while (await this.marker.isInstalling(installation)) {
        await this.sleepFn(this.pollIntervalMs, signal);
      }
    }

    const gate = this.gateFor(key);
    const releaseTurnstile = await gate.turnstile.acquire(1, signal);
    let releaseRoom: () => void;
    try {
      // Holding `turnstile` guarantees no update currently holds `room`, so taking 1 room permit
      // here succeeds immediately without creating a window for an update to overtake.
      releaseRoom = await gate.room.acquire(1, signal);
    } finally {
      releaseTurnstile();
    }

    const session = opts?.session;
    if (session) {
      gate.sessions.add(session);
      void session.closed.finally(() => {
        gate.sessions.delete(session);
      });
    }

    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      releaseRoom();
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
      release();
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
      // processes wait for the install itself rather than our local drain.
      if (opts?.installation) {
        releaseMarker = await this.marker.hold(opts.installation);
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
  readonly updatedAt: number;
  readonly provider?: string;
  readonly location?: string;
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

function isLockRecordLive(
  raw: string,
  staleMs: number,
  nowMs: number,
  currentHostname: string,
): boolean {
  try {
    const parsed = JSON.parse(raw) as Partial<LockRecord>;
    if (
      typeof parsed.token !== "string" ||
      parsed.token.length === 0 ||
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.hostname !== "string" ||
      typeof parsed.updatedAt !== "number" ||
      !Number.isFinite(parsed.updatedAt)
    ) {
      return false;
    }
    if (nowMs - parsed.updatedAt >= staleMs) {
      return false;
    }
    if (parsed.hostname === currentHostname) {
      if (parsed.pid === process.pid) {
        return activeLocalTokens.has(parsed.token);
      }
      return isPidAlive(parsed.pid);
    }
    // Different host sharing a network volume/PVC: rely on heartbeat freshness.
    return true;
  } catch {
    return false;
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, content, { mode: 0o600 });
  try {
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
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

/**
 * Filesystem-backed InstallingMarker that publishes per-installation lock files with heartbeat
 * timestamps so sibling runner processes sharing a host or PVC wait while binaries are replaced.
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

  const isLiveFile = async (filePath: string): Promise<boolean> => {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return isLockRecordLive(raw, staleMs, nowFn(), currentHostname);
    } catch {
      return false;
    }
  };

  return {
    isInstalling: async (installation: Installation): Promise<boolean> => {
      // A marker directory that cannot be read must not stall sessions.
      const entries = await fs.readdir(directory).catch(() => [] as string[]);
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
        matching.map((name) => isLiveFile(path.join(directory, name))),
      );
      return results.includes(true);
    },

    hold: async (installation: LocatedInstallation): Promise<() => Promise<void>> => {
      const token = crypto.randomUUID();
      const startedAt = nowFn();
      const filePath = path.join(directory, `${locationPrefix(installation)}${token}.lock`);
      const makePayload = () =>
        JSON.stringify({
          token,
          pid: process.pid,
          hostname: currentHostname,
          startedAt,
          updatedAt: nowFn(),
          provider: installation.provider,
          location: installation.location,
        } satisfies LockRecord);

      activeLocalTokens.add(token);
      try {
        await fs.mkdir(directory, { recursive: true });
        await atomicWriteFile(filePath, makePayload());
      } catch (err) {
        activeLocalTokens.delete(token);
        log?.("warn", "Could not publish cross-process installing marker", {
          provider: installation.provider,
          error: err instanceof Error ? err.message : String(err),
        });
        return async () => {};
      }

      let released = false;
      const timer = setInterval(() => {
        if (released) {
          return;
        }
        void atomicWriteFile(filePath, makePayload()).catch(() => undefined);
      }, heartbeatMs);
      timer.unref?.();

      return async () => {
        if (released) {
          return;
        }
        released = true;
        clearInterval(timer);
        activeLocalTokens.delete(token);
        await fs.unlink(filePath).catch(() => undefined);
      };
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
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_WORK_LEASE_HEARTBEAT_MS;
  const nowFn = options?.now ?? Date.now;
  const currentHostname = options?.hostname ?? os.hostname();
  const token = crypto.randomUUID();
  const startedAt = nowFn();
  const filePath = path.join(directory, `${WORK_LEASE_PREFIX}${token}.lock`);

  const makePayload = () =>
    JSON.stringify({
      token,
      pid: process.pid,
      hostname: currentHostname,
      startedAt,
      updatedAt: nowFn(),
    } satisfies LockRecord);

  activeLocalTokens.add(token);
  try {
    await fs.mkdir(directory, { recursive: true });
    await atomicWriteFile(filePath, makePayload());
  } catch (err) {
    activeLocalTokens.delete(token);
    throw err;
  }

  let released = false;
  const timer = setInterval(() => {
    if (released) {
      return;
    }
    void atomicWriteFile(filePath, makePayload()).catch(() => undefined);
  }, heartbeatMs);
  timer.unref?.();

  return {
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      clearInterval(timer);
      activeLocalTokens.delete(token);
      await fs.unlink(filePath).catch(() => undefined);
    },
  };
}

/**
 * Returns whether any runner process sharing `directory` holds a live work lease.
 * A missing directory means no process has published work; an unreadable directory or unreadable
 * lease file conservatively counts as busy (matching T3 Code).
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
    (name) => name.startsWith(WORK_LEASE_PREFIX) && name.endsWith(".lock"),
  );
  if (leaseFiles.length === 0) {
    return false;
  }

  const checks = await Promise.all(
    leaseFiles.map(async (name) => {
      try {
        const raw = await fs.readFile(path.join(directory, name), "utf8");
        return isLockRecordLive(raw, staleMs, nowFn(), currentHostname);
      } catch (err) {
        // Vanished between readdir and readFile means released; other errors count as busy.
        return (err as NodeJS.ErrnoException).code !== "ENOENT";
      }
    }),
  );
  return checks.includes(true);
}

/**
 * Serializes cross-process updates for the same `lockKey` using atomic `link(2)` publication
 * and stale lock reclamation. Falls back gracefully if the lock directory is unusable.
 */
export async function withMachineUpdateLock<T>(
  lockKey: string,
  fn: () => Promise<T>,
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

  let releaseLock: (() => Promise<void>) | undefined;
  try {
    await fs.mkdir(directory, { recursive: true });
    for (;;) {
      if (signal?.aborted) {
        throw abortError(signal);
      }
      const token = crypto.randomUUID();
      const startedAt = nowFn();
      const makePayload = () =>
        JSON.stringify({
          token,
          pid: process.pid,
          hostname: currentHostname,
          startedAt,
          updatedAt: nowFn(),
        } satisfies LockRecord);
      const initialPayload = makePayload();

      activeLocalTokens.add(token);
      let published: { readonly dev: number; readonly ino: number } | undefined;
      try {
        published = await publishExclusiveFile(lockPath, initialPayload);
      } catch (err) {
        activeLocalTokens.delete(token);
        throw err;
      }

      if (published) {
        let released = false;
        const timer = setInterval(() => {
          if (released) {
            return;
          }
          void atomicWriteFile(lockPath, makePayload()).catch(() => undefined);
        }, heartbeatMs);
        timer.unref?.();

        releaseLock = async () => {
          if (released) {
            return;
          }
          released = true;
          clearInterval(timer);
          activeLocalTokens.delete(token);
          try {
            const raw = await fs.readFile(lockPath, "utf8");
            const parsed = JSON.parse(raw) as Partial<LockRecord>;
            if (parsed.token === token) {
              await fs.unlink(lockPath).catch(() => undefined);
            }
          } catch {
            // already gone
          }
        };
        break;
      }

      activeLocalTokens.delete(token);
      const existingRaw = await fs.readFile(lockPath, "utf8").catch(() => undefined);
      if (existingRaw === undefined) {
        continue;
      }
      if (!isLockRecordLive(existingRaw, staleMs, nowFn(), currentHostname)) {
        // Reclaim clearly stale lock and immediately retry acquisition.
        const currentRaw = await fs.readFile(lockPath, "utf8").catch(() => undefined);
        if (currentRaw === existingRaw) {
          await fs.unlink(lockPath).catch(() => undefined);
          continue;
        }
      }
      await sleepFn(pollIntervalMs, signal);
    }
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    log?.("warn", "Could not acquire cross-process provider update lock; continuing locally", {
      lockKey,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    return await fn();
  } finally {
    if (releaseLock) {
      await releaseLock().catch(() => undefined);
    }
  }
}
