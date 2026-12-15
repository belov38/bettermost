// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ 7970cede136f, MIT License, Copyright (c) T3 Tools).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, link, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type LogFn = (level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) => void;

export interface CliReleaseAsset {
  readonly version: string;
  readonly url: string;
  readonly sha512: string;
  readonly executableName: string;
}
export interface CliVersionsFile {
  readonly antigravity: {
    readonly version: string;
    readonly targets: Readonly<Record<string, { url: string; sha512: string }>>;
  };
}
export type CliInstallPhase = "idle" | "installing" | "ready" | "failed";
export interface CliInstallStatus {
  readonly phase: CliInstallPhase;
  readonly version?: string;
  readonly error?: string;
}

export const ANTIGRAVITY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const ANTIGRAVITY_STORAGE_PREFIX = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";
const ANTIGRAVITY_EXECUTABLE = "antigravity";
const MARKER = ".install-complete.json";
const LOCK_WAIT_MS = 60_000;
const LOCK_MAX_AGE_MS = 15 * 60_000;
const RECLAIM_LOCK_MAX_AGE_MS = 60_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const activeLockTokens = new Set<string>();

export function antigravityTarget(platform: NodeJS.Platform, arch: string, musl: boolean): string | undefined {
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) return undefined;
  return `linux_${arch === "x64" ? "amd64" : "arm64"}${musl ? "_musl" : ""}`;
}

/** Expected `<ver>-<digits>/<folder>/<file>` tail of a storage URL for a target, or undefined if unsupported. */
function expectedTail(target: string): { folder: string; file: string } | undefined {
  const m = /^linux_(amd64|arm64)(_musl)?$/u.exec(target);
  if (!m) return undefined;
  const cpu = m[1] === "amd64" ? "x64" : "arm64";
  const musl = m[2] !== undefined;
  return {
    folder: `linux-${cpu === "x64" ? "x64" : "arm"}${musl ? "-musl" : ""}`,
    file: `cli_linux_${cpu}${musl ? "_musl" : ""}.tar.gz`,
  };
}

function urlMatchesTarget(url: string, version: string, target: string): boolean {
  const tail = expectedTail(target);
  if (!tail || !url.startsWith(`${ANTIGRAVITY_STORAGE_PREFIX}${version}-`)) return false;
  const rest = url.slice(`${ANTIGRAVITY_STORAGE_PREFIX}${version}-`.length);
  return /^\d+\//u.test(rest) && rest.replace(/^\d+\//u, "") === `${tail.folder}/${tail.file}`;
}

function toAsset(version: string, url: string, sha512: string, target: string): CliReleaseAsset | undefined {
  if (!/^\d+\.\d+\.\d+$/u.test(version) || !/^[a-fA-F0-9]{128}$/u.test(sha512)) return undefined;
  if (!urlMatchesTarget(url, version, target)) return undefined;
  return { version, url, sha512: sha512.toLowerCase(), executableName: ANTIGRAVITY_EXECUTABLE };
}

export function pinnedAntigravityAsset(file: CliVersionsFile, target: string): CliReleaseAsset | undefined {
  const entry = file.antigravity.targets[target];
  return entry ? toAsset(file.antigravity.version, entry.url, entry.sha512, target) : undefined;
}

export function parseAntigravityManifest(value: unknown, target: string): CliReleaseAsset | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { version, url, sha512 } = value as Record<string, unknown>;
  if (typeof version !== "string" || typeof url !== "string" || typeof sha512 !== "string") return undefined;
  return toAsset(version, url, sha512, target);
}

interface Marker {
  version: string;
  sha512: string;
  executableName: string;
  installedAt: string;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isExecutableFile = (p: string) => stat(p).then((st) => st.isFile() && (st.mode & 0o111) !== 0, () => false);

function runTar(args: string[], stdoutTo?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    let written: Promise<void> | undefined;
    if (stdoutTo) {
      written = pipeline(child.stdout, createWriteStream(stdoutTo, { mode: 0o755 }));
      written.catch((e) => {
        child.kill();
        reject(e);
      });
    } else child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`tar failed (${code}): ${err.trim()}`));
      (written ?? Promise.resolve()).then(() => resolve(out), reject);
    });
  });
}

export class ManagedCliInstaller {
  private readonly toolDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly validate: (exe: string) => Promise<void>;
  private readonly downloadTimeoutMs: number;
  private readonly log?: LogFn;
  private state: CliInstallStatus = { phase: "idle" };
  private chain: Promise<unknown> = Promise.resolve();
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(opts: {
    rootDir: string;
    tool: string;
    fetchImpl?: typeof fetch;
    validate: (exe: string) => Promise<void>;
    downloadTimeoutMs?: number;
    log?: LogFn;
  }) {
    this.toolDir = path.join(opts.rootDir, opts.tool);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.validate = opts.validate;
    this.downloadTimeoutMs = opts.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.log = opts.log;
  }

  status(): CliInstallStatus {
    return this.state;
  }

  toolDirectory(): string {
    return this.toolDir;
  }

  async currentVersion(): Promise<string | undefined> {
    const marker = await this.readMarker(path.join(this.toolDir, "current"));
    return marker?.version;
  }

  async currentExecutable(): Promise<string | undefined> {
    const marker = await this.readMarker(path.join(this.toolDir, "current"));
    return marker ? path.join(this.toolDir, "current", marker.executableName) : undefined;
  }

  ensure(asset: CliReleaseAsset, signal?: AbortSignal): Promise<string> {
    const key = this.dirName(asset);
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const run = this.chain.then(() => this.install(asset, signal));
    this.chain = run.catch(() => undefined);
    const tracked = run.finally(() => this.inflight.delete(key));
    this.inflight.set(key, tracked);
    return tracked;
  }

  /**
   * Resolves a release asset asynchronously (e.g., reading cli-versions.json or fetching a remote
   * manifest) and installs it while reporting `installing` → `ready` | `failed` across the whole
   * lifecycle so resolution/network failures surface cleanly as `failed`.
   */
  ensureFrom(
    resolveAsset: () => Promise<CliReleaseAsset | undefined>,
    signal?: AbortSignal,
  ): Promise<string> {
    this.state = { phase: "installing" };
    const run = this.chain.then(async () => {
      this.state = { phase: "installing" };
      let asset: CliReleaseAsset | undefined;
      try {
        asset = await resolveAsset();
        if (!asset) {
          throw new Error("no matching CLI release asset found for platform");
        }
      } catch (e) {
        this.state = { phase: "failed", error: errMsg(e) };
        this.log?.("warn", "CLI release resolution failed", {
          tool: path.basename(this.toolDir),
          error: errMsg(e),
        });
        throw e;
      }
      return this.install(asset, signal);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private dirName(asset: CliReleaseAsset) {
    return `${asset.version}-${asset.sha512.slice(0, 12)}`;
  }

  private async readMarker(dir: string): Promise<Marker | undefined> {
    try {
      const m = JSON.parse(await readFile(path.join(dir, MARKER), "utf8")) as Marker;
      return typeof m.executableName === "string" && (await isExecutableFile(path.join(dir, m.executableName))) ? m : undefined;
    } catch {
      return undefined;
    }
  }

  private async install(asset: CliReleaseAsset, signal?: AbortSignal): Promise<string> {
    this.state = { phase: "installing", version: asset.version };
    try {
      if (path.basename(asset.executableName) !== asset.executableName || /[\n\r]/u.test(asset.executableName)) {
        throw new Error("unexpected archive: invalid executable name");
      }
      await mkdir(this.toolDir, { recursive: true });
      const { release, lockIdentity } = await this.acquireLock();
      try {
        const exe = await this.installLocked(asset, lockIdentity, signal);
        this.state = { phase: "ready", version: asset.version };
        this.log?.("info", "CLI ready", { tool: path.basename(this.toolDir), version: asset.version });
        return exe;
      } finally {
        await release();
      }
    } catch (e) {
      this.state = { phase: "failed", version: asset.version, error: errMsg(e) };
      this.log?.("warn", "CLI install failed", { tool: path.basename(this.toolDir), error: errMsg(e) });
      throw e;
    }
  }

  private async installLocked(asset: CliReleaseAsset, lockIdentity: string, signal?: AbortSignal): Promise<string> {
    const activeGuardPrefix = `.lock.reclaim.${lockIdentity}.`;
    for (const name of await readdir(this.toolDir)) {
      if (name.endsWith(".partial")) {
        await rm(path.join(this.toolDir, name), { recursive: true, force: true });
      } else if (name.startsWith(".lock.reclaim.") && !name.endsWith(".tmp") && !name.startsWith(activeGuardPrefix)) {
        // Safe to prune published stale guards for prior lock instances once we hold a new .lock.
        const raw = await readFile(path.join(this.toolDir, name), "utf8").catch(() => undefined);
        if (raw !== undefined && this.lockIsStale(raw, RECLAIM_LOCK_MAX_AGE_MS)) {
          await unlink(path.join(this.toolDir, name)).catch(() => undefined);
        }
      }
    }
    const name = this.dirName(asset);
    const finalDir = path.join(this.toolDir, name);
    const exeFinal = path.join(finalDir, asset.executableName);
    const currentLink = path.join(this.toolDir, "current");
    const previous = await readlink(currentLink).catch(() => undefined);

    if (await this.readMarker(finalDir)) {
      if (previous !== name) await this.switchCurrent(name);
      return exeFinal;
    }
    await rm(finalDir, { recursive: true, force: true });

    const partial = `${finalDir}.partial`;
    try {
      await mkdir(partial, { recursive: true });
      const archive = path.join(partial, "archive");
      await this.download(asset, archive, signal);
      await this.checkArchive(archive, asset.executableName);
      const exe = path.join(partial, asset.executableName);
      await runTar(["-xOzf", archive, asset.executableName], exe);
      await chmod(exe, 0o755);
      await this.validate(exe);
      await rm(archive, { force: true });
      const marker: Marker = { version: asset.version, sha512: asset.sha512, executableName: asset.executableName, installedAt: new Date().toISOString() };
      await writeFile(path.join(partial, MARKER), JSON.stringify(marker));
      await rename(partial, finalDir);
    } catch (e) {
      await rm(partial, { recursive: true, force: true });
      throw e;
    }
    await this.switchCurrent(name);
    await this.prune(new Set([name, ...(previous ? [previous] : [])]));
    return exeFinal;
  }

  private async download(asset: CliReleaseAsset, dest: string, signal?: AbortSignal): Promise<void> {
    const hash = createHash("sha512");
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(new Error(`download timed out after ${this.downloadTimeoutMs}ms`)),
      this.downloadTimeoutMs,
    );
    timer.unref?.();
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;
    try {
      const res = await this.fetchImpl(asset.url, { signal: combinedSignal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      await pipeline(
        Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(dest),
        { signal: combinedSignal },
      );
    } catch (e) {
      const reason = combinedSignal.aborted ? combinedSignal.reason : e;
      const cause = reason instanceof Error && reason.cause ? `: ${errMsg(reason.cause)}` : "";
      throw new Error(`download failed: ${errMsg(reason)}${cause}`);
    } finally {
      clearTimeout(timer);
    }
    if (hash.digest("hex") !== asset.sha512.toLowerCase()) throw new Error("checksum mismatch: downloaded archive does not match pinned sha512");
  }

  private async checkArchive(archive: string, exeName: string): Promise<void> {
    const names = (await runTar(["-tzf", archive])).split("\n").filter(Boolean);
    const verbose = (await runTar(["-tvzf", archive])).split("\n").filter(Boolean);
    if (names.length !== 1 || names[0] !== exeName || verbose.length !== 1 || verbose[0]?.[0] !== "-") {
      throw new Error(`unexpected archive contents: expected a single regular file named ${exeName}`);
    }
  }

  private async switchCurrent(name: string): Promise<void> {
    const tmp = path.join(this.toolDir, `current.tmp-${process.pid}`);
    await rm(tmp, { force: true });
    await symlink(name, tmp);
    await rename(tmp, path.join(this.toolDir, "current"));
  }

  private async prune(keep: Set<string>): Promise<void> {
    for (const name of await readdir(this.toolDir)) {
      if (keep.has(name) || name === "current" || name.startsWith(".") || name.startsWith("current.tmp-")) continue;
      await rm(path.join(this.toolDir, name), { recursive: true, force: true });
    }
  }

  private lockIsStale(raw: string, maxAgeMs = LOCK_MAX_AGE_MS): boolean {
    try {
      const l = JSON.parse(raw) as { token?: unknown; pid?: unknown; hostname?: unknown; startedAt?: unknown };
      if (typeof l.pid !== "number" || !Number.isInteger(l.pid) || l.pid <= 0) return true;
      if (l.hostname !== hostname()) return true;
      if (l.pid === process.pid) {
        if (typeof l.token !== "string" || !activeLockTokens.has(l.token)) return true;
      }
      const started = typeof l.startedAt === "string" ? Date.parse(l.startedAt) : Number.NaN;
      if (!(Date.now() - started < maxAgeMs)) return true;
      try {
        process.kill(l.pid, 0);
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== "EPERM";
      }
      return false;
    } catch {
      return true;
    }
  }

  private async publishLockFile(targetPath: string, payload: string): Promise<{ dev: number; ino: number } | undefined> {
    const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, payload);
    try {
      const st = await lstat(tmp);
      await link(tmp, targetPath);
      return { dev: st.dev, ino: st.ino };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return undefined;
      throw e;
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }

  private lockGuardIdentity(dev: number, ino: number, raw: string): string {
    const contentHash = createHash("sha256").update(raw).digest("hex").slice(0, 12);
    return `${dev}-${ino}-${contentHash}`;
  }

  /**
   * Ownership-safe lock removal: serializes stale-lock reclamation and owner release on
   * append-only per-lock-instance generation guards (`.lock.reclaim.<dev>-<ino>-<hash12>.<gen>`).
   * Keying by `(dev, ino, sha256(raw))` prevents collisions under Linux inode reuse.
   * A stale guard is never unlinked by another process; instead, a reclaimer advances to `<gen+1>`
   * via atomic link(2) so two concurrent reclaimers can never unlink each other's guard or lock.
   */
  private async unlinkLockIfMatches(
    lockPath: string,
    expectedDev: number,
    expectedIno: number,
    expectedRaw: string,
    predicate: (raw: string) => boolean,
  ): Promise<boolean> {
    const guardBase = path.join(
      this.toolDir,
      `.lock.reclaim.${this.lockGuardIdentity(expectedDev, expectedIno, expectedRaw)}`,
    );
    const maxGenerations = 64;
    let guard: { dev: number; ino: number } | undefined;
    let guardPath = "";
    let guardToken = "";

    for (let gen = 0; gen < maxGenerations; gen++) {
      const candidatePath = `${guardBase}.${gen}`;
      const candidateToken = randomUUID();
      const guardPayload = JSON.stringify({
        token: candidateToken,
        pid: process.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
      });
      // Register token BEFORE publication so same-process concurrent readers never see it as stale.
      activeLockTokens.add(candidateToken);
      let published: { dev: number; ino: number } | undefined;
      try {
        published = await this.publishLockFile(candidatePath, guardPayload);
      } catch (err) {
        activeLockTokens.delete(candidateToken);
        throw err;
      }
      if (published) {
        guard = published;
        guardPath = candidatePath;
        guardToken = candidateToken;
        break;
      }
      activeLockTokens.delete(candidateToken);
      let existingGuardRaw: string;
      try {
        existingGuardRaw = await readFile(candidatePath, "utf8");
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") {
          // Guard vanished between link(2) EEXIST and readFile; retry the same generation.
          gen--;
          continue;
        }
        // Unreadable guard (EACCES/EIO): cannot confirm staleness, so stop without advancing.
        return false;
      }
      if (!this.lockIsStale(existingGuardRaw, RECLAIM_LOCK_MAX_AGE_MS)) {
        // Another live process currently owns this guard generation for the same lock instance.
        return false;
      }
      // Guard at `gen` was read and confirmed stale; advance to `gen + 1` without unlinking `gen`.
    }
    if (!guard) return false;

    try {
      const cur = await lstat(lockPath).catch(() => undefined);
      if (!cur || cur.dev !== expectedDev || cur.ino !== expectedIno) return false;
      const curRaw = await readFile(lockPath, "utf8").catch(() => undefined);
      if (curRaw === undefined || curRaw !== expectedRaw || !predicate(curRaw)) return false;
      await unlink(lockPath).catch(() => undefined);
      return true;
    } finally {
      activeLockTokens.delete(guardToken);
      // Only the creator of this generation unlinks its own guard file (verified by inode).
      const curGuard = await lstat(guardPath).catch(() => undefined);
      if (curGuard && curGuard.dev === guard.dev && curGuard.ino === guard.ino) {
        await unlink(guardPath).catch(() => undefined);
      }
    }
  }

  private async acquireLock(): Promise<{ release: () => Promise<void>; lockIdentity: string }> {
    const lock = path.join(this.toolDir, ".lock");
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      const token = randomUUID();
      const payload = JSON.stringify({
        token,
        pid: process.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
      });
      // Register token BEFORE link(2) so another same-process installer never mistakes it for stale.
      activeLockTokens.add(token);
      let acquired: { dev: number; ino: number } | undefined;
      try {
        acquired = await this.publishLockFile(lock, payload);
      } catch (err) {
        activeLockTokens.delete(token);
        throw err;
      }
      if (acquired) {
        const lockIdentity = this.lockGuardIdentity(acquired.dev, acquired.ino, payload);
        return {
          lockIdentity,
          release: async () => {
            activeLockTokens.delete(token);
            await this.unlinkLockIfMatches(lock, acquired.dev, acquired.ino, payload, (raw) => {
              try {
                return (JSON.parse(raw) as { token?: unknown }).token === token;
              } catch {
                return false;
              }
            });
          },
        };
      }
      activeLockTokens.delete(token);
      const curStat = await lstat(lock).catch(() => undefined);
      const raw = curStat ? await readFile(lock, "utf8").catch(() => undefined) : undefined;
      if (!curStat || raw === undefined) continue;
      if (this.lockIsStale(raw)) {
        const reclaimed = await this.unlinkLockIfMatches(lock, curStat.dev, curStat.ino, raw, (r) => this.lockIsStale(r));
        if (reclaimed) continue;
      }
      if (Date.now() > deadline) throw new Error("timed out waiting for install lock held by another process");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
