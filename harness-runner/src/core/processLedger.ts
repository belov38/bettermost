import {
  execFile,
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ProcessIdentity {
  readonly pid: number;
  readonly startTime: string;
}

export interface ProcessMemberIdentity {
  readonly pid: number;
  readonly startTime: string;
  readonly command: string;
}

export interface ProcessLedgerEntry {
  readonly version: 1;
  readonly pgid: number;
  readonly pid: number;
  readonly startTime: string;
  readonly command: string;
  readonly stateDir: string;
  readonly owner: ProcessIdentity;
  readonly members?: ReadonlyArray<ProcessMemberIdentity>;
}

export interface TrackedProcessHandle {
  readonly child: ChildProcess;
  readonly pgid: number;
  readonly stop: (timeoutMs?: number) => Promise<void>;
  readonly untrack: () => Promise<void>;
  readonly isAlive: () => Promise<boolean>;
}

interface ObservedProcess {
  readonly pid: number;
  readonly pgid: number;
  readonly startTime: string;
  readonly command: string;
  readonly zombie: boolean;
}

const ENTRY_DIRECTORY = "processes";
const ENTRY_FILE_RE = /^\d+\.json$/;
const DARWIN_PS_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/;
const STOP_POLL_INTERVAL_MS = 50;
const DEFAULT_STOP_TIMEOUT_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signalProcessGroup(pgid: number, signal: NodeJS.Signals | 0): void {
  process.kill(-pgid, signal);
}

function groupExists(pgid: number): boolean {
  try {
    signalProcessGroup(pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

function parseDarwinPs(output: string): ObservedProcess[] {
  const results: ObservedProcess[] = [];
  for (const line of output.split("\n")) {
    const match = DARWIN_PS_LINE_RE.exec(line);
    if (!match) continue;
    results.push({
      pid: Number(match[1]),
      pgid: Number(match[2]),
      zombie: match[3]!.startsWith("Z"),
      startTime: match[4]!,
      command: match[5]!.trimEnd(),
    });
  }
  return results;
}

async function observeLinux(
  pid: number,
  expectedGroup?: number,
): Promise<ObservedProcess | undefined> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx === -1) return undefined;
    const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    const startTime = fields[19];
    if (!Number.isSafeInteger(pgid) || !startTime) return undefined;
    if (expectedGroup !== undefined && pgid !== expectedGroup) return undefined;
    const cmdline = await fs.readFile(`/proc/${pid}/cmdline`, "utf8");
    return {
      pid,
      pgid,
      startTime,
      command: cmdline.replace(/\0$/, "").replaceAll("\0", " "),
      zombie: fields[0] === "Z",
    };
  } catch {
    return undefined;
  }
}

async function observeDarwin(pid: number): Promise<ObservedProcess | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "/bin/ps",
      ["-ww", "-o", "pid=,pgid=,stat=,lstart=,args=", "-p", String(pid)],
      {
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        timeout: 5_000,
      },
    );
    return parseDarwinPs(stdout).find((entry) => entry.pid === pid);
  } catch {
    return undefined;
  }
}

async function observeProcess(pid: number): Promise<ObservedProcess | undefined> {
  if (process.platform === "linux") {
    return observeLinux(pid);
  }
  if (process.platform === "darwin") {
    return observeDarwin(pid);
  }
  return undefined;
}

async function observeGroup(pgid: number): Promise<ObservedProcess[]> {
  if (process.platform === "linux") {
    try {
      const names = await fs.readdir("/proc");
      const found: ObservedProcess[] = [];
      for (const name of names) {
        if (!/^\d+$/.test(name)) continue;
        const obs = await observeLinux(Number(name), pgid);
        if (obs && !obs.zombie) found.push(obs);
      }
      return found;
    } catch {
      return [];
    }
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "/bin/ps",
        ["-ww", "-o", "pid=,pgid=,stat=,lstart=,args=", "-A"],
        {
          env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
          timeout: 5_000,
        },
      );
      return parseDarwinPs(stdout).filter((p) => p.pgid === pgid && !p.zombie);
    } catch {
      return [];
    }
  }
  return [];
}

async function stopGroupGracefully(
  pgid: number,
  timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
): Promise<void> {
  try {
    signalProcessGroup(pgid, "SIGTERM");
  } catch {
    return;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && groupExists(pgid)) {
    await sleep(STOP_POLL_INTERVAL_MS);
  }

  if (groupExists(pgid)) {
    try {
      signalProcessGroup(pgid, "SIGKILL");
    } catch {
      // Group exited right before SIGKILL
    }
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline && groupExists(pgid)) {
      await sleep(25);
    }
  }
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(tmpPath, content, "utf8");
  await fs.rename(tmpPath, filePath);
}

function parseEntry(raw: string): ProcessLedgerEntry | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.version !== 1 ||
      typeof parsed.pgid !== "number" ||
      typeof parsed.pid !== "number" ||
      typeof parsed.startTime !== "string" ||
      typeof parsed.command !== "string" ||
      typeof parsed.stateDir !== "string" ||
      typeof parsed.owner !== "object" ||
      parsed.owner === null
    ) {
      return undefined;
    }
    const owner = parsed.owner as Record<string, unknown>;
    if (typeof owner.pid !== "number" || typeof owner.startTime !== "string") {
      return undefined;
    }
    const members: ProcessMemberIdentity[] = [];
    if (Array.isArray(parsed.members)) {
      for (const item of parsed.members) {
        if (
          typeof item === "object" &&
          item !== null &&
          typeof (item as Record<string, unknown>).pid === "number" &&
          typeof (item as Record<string, unknown>).startTime === "string" &&
          typeof (item as Record<string, unknown>).command === "string"
        ) {
          members.push({
            pid: (item as Record<string, unknown>).pid as number,
            startTime: (item as Record<string, unknown>).startTime as string,
            command: (item as Record<string, unknown>).command as string,
          });
        }
      }
    }
    return {
      version: 1,
      pgid: parsed.pgid,
      pid: parsed.pid,
      startTime: parsed.startTime,
      command: parsed.command,
      stateDir: parsed.stateDir,
      owner: {
        pid: owner.pid,
        startTime: owner.startTime,
      },
      ...(members.length > 0 ? { members } : {}),
    };
  } catch {
    return undefined;
  }
}

export class ProcessLedger {
  private readonly stateDir: string;
  private readonly directory: string;
  private readonly owner: ProcessIdentity | undefined;
  private readonly recordable: boolean;

  private constructor(stateDir: string, owner: ProcessIdentity | undefined) {
    this.stateDir = path.resolve(stateDir);
    this.directory = path.join(this.stateDir, ENTRY_DIRECTORY);
    this.owner = owner;
    this.recordable = process.platform === "linux" || process.platform === "darwin";
  }

  static async create(options: {
    readonly stateDir: string;
    readonly ownerPid?: number;
  }): Promise<ProcessLedger> {
    const ownerPid = options.ownerPid ?? process.pid;
    const observed = await observeProcess(ownerPid);
    const owner = observed ? { pid: ownerPid, startTime: observed.startTime } : undefined;
    return new ProcessLedger(options.stateDir, owner);
  }

  async spawn(
    command: string,
    args: ReadonlyArray<string>,
    options: Omit<SpawnOptions, "detached"> = {},
  ): Promise<TrackedProcessHandle> {
    const detached = this.recordable;
    const child = nodeSpawn(command, [...args], {
      ...options,
      detached,
    });

    if (!child.pid) {
      await new Promise<void>((_, reject) => {
        child.once("error", reject);
      });
    }

    const pgid = child.pid!;
    const entryPath = path.join(this.directory, `${pgid}.json`);
    let recordedEntry: ProcessLedgerEntry | undefined;

    if (this.recordable && this.owner) {
      try {
        const leader = await observeProcess(pgid);
        let groupMembers: ObservedProcess[] | undefined;
        let member: ObservedProcess | undefined =
          leader && !leader.zombie && leader.pgid === pgid ? leader : undefined;
        if (!member) {
          groupMembers = await observeGroup(pgid);
          member = groupMembers[0];
        }
        if (member) {
          const recordedMembers: ProcessMemberIdentity[] = (
            groupMembers ?? [member]
          ).map((m) => ({
            pid: m.pid,
            startTime: m.startTime,
            command: m.command,
          }));
          const entry: ProcessLedgerEntry = {
            version: 1,
            pgid,
            pid: member.pid,
            startTime: member.startTime,
            command: member.command,
            stateDir: this.stateDir,
            owner: this.owner,
            ...(recordedMembers.length > 0 ? { members: recordedMembers } : {}),
          };
          await writeFileAtomically(entryPath, JSON.stringify(entry));
          recordedEntry = entry;
        }
      } catch (err) {
        // Never leave an untracked detached process group behind if recording fails
        await stopGroupGracefully(pgid, 500);
        throw err;
      }
    }

    const untrack = async (): Promise<void> => {
      try {
        await fs.rm(entryPath, { force: true });
      } catch {
        // ignore removal failure
      }
    };

    // Only untrack on leader exit if the entire process group is actually empty.
    // If grandchildren remain alive in PGID, record their verified identities so crash recovery
    // can safely reap them without risking signaling a reused PGID.
    const refreshOrUntrackOnExit = async (): Promise<void> => {
      if (!this.recordable || !groupExists(pgid)) {
        await untrack();
        return;
      }
      const surviving = await observeGroup(pgid);
      if (surviving.length === 0) {
        await untrack();
        return;
      }
      if (recordedEntry) {
        const updated: ProcessLedgerEntry = {
          ...recordedEntry,
          members: surviving.map((m) => ({
            pid: m.pid,
            startTime: m.startTime,
            command: m.command,
          })),
        };
        recordedEntry = updated;
        try {
          await writeFileAtomically(entryPath, JSON.stringify(updated));
        } catch {
          // best effort
        }
      }
    };
    if (child.exitCode !== null || child.signalCode !== null) {
      await refreshOrUntrackOnExit();
    } else {
      child.once("exit", () => {
        void refreshOrUntrackOnExit();
      });
    }

    let stopPromise: Promise<void> | undefined;
    const stop = async (timeoutMs = DEFAULT_STOP_TIMEOUT_MS): Promise<void> => {
      if (stopPromise) {
        return stopPromise;
      }
      stopPromise = (async () => {
        if (this.recordable) {
          const safeToSignal = await this.verifyGroupStillOwned(pgid, recordedEntry);
          if (safeToSignal) {
            await stopGroupGracefully(pgid, timeoutMs);
          }
          if (!groupExists(pgid) || !safeToSignal) {
            await untrack();
          }
        } else {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
          await untrack();
        }
      })();
      return stopPromise;
    };

    const isAlive = async (): Promise<boolean> => {
      if (this.recordable) {
        return this.verifyGroupStillOwned(pgid, recordedEntry);
      }
      return child.exitCode === null && child.signalCode === null;
    };

    return { child, pgid, stop, untrack, isAlive };
  }

  async reapOrphans(): Promise<number> {
    if (!this.recordable) {
      return 0;
    }

    let names: string[];
    try {
      names = await fs.readdir(this.directory);
    } catch {
      return 0;
    }

    let reapedCount = 0;
    for (const name of names) {
      if (!ENTRY_FILE_RE.test(name)) continue;
      const entryPath = path.join(this.directory, name);
      try {
        const raw = await fs.readFile(entryPath, "utf8");
        const entry = parseEntry(raw);
        if (!entry || entry.stateDir !== this.stateDir) {
          await fs.rm(entryPath, { force: true });
          continue;
        }

        const ownerObserved = await observeProcess(entry.owner.pid);
        if (
          ownerObserved &&
          !ownerObserved.zombie &&
          ownerObserved.startTime === entry.owner.startTime
        ) {
          continue;
        }

        const target = await observeProcess(entry.pid);
        let shouldSignal = false;
        let removeEntry = true;

        if (target && !target.zombie) {
          // Recorded PID is live: ONLY signal if full identity matches (prevents recycled PID kill)
          shouldSignal =
            target.pgid === entry.pgid &&
            target.startTime === entry.startTime &&
            target.command === entry.command;
        } else if (groupExists(entry.pgid) && entry.members && entry.members.length > 0) {
          // Recorded leader exited (or is zombie): ONLY signal if at least one live group member
          // matches a previously recorded (pid, startTime, command) identity for this group.
          // This guarantees a recycled PGID whose new leader also exited is NEVER signaled.
          const liveMembers = await observeGroup(entry.pgid);
          shouldSignal = liveMembers.some((live) =>
            entry.members!.some(
              (rec) =>
                live.pid === rec.pid &&
                live.pgid === entry.pgid &&
                live.startTime === rec.startTime &&
                live.command === rec.command,
            ),
          );
        }

        if (shouldSignal) {
          await stopGroupGracefully(entry.pgid);
          reapedCount++;
          // Only drop ledger file once the group is actually gone
          removeEntry = !groupExists(entry.pgid);
        }

        if (removeEntry) {
          await fs.rm(entryPath, { force: true });
        }
      } catch {
        try {
          await fs.rm(entryPath, { force: true });
        } catch {
          // ignore
        }
      }
    }

    return reapedCount;
  }

  private async verifyGroupStillOwned(
    pgid: number,
    entry: ProcessLedgerEntry | undefined,
  ): Promise<boolean> {
    if (!groupExists(pgid)) {
      return false;
    }
    if (!entry) {
      return true;
    }
    const observed = await observeProcess(entry.pid);
    if (observed) {
      if (observed.zombie) {
        // Leader is zombie while grandchildren may still inhabit PGID; check group members
        const members = await observeGroup(pgid);
        return members.length > 0;
      }
      // If PID exists and is NOT zombie, it must match our recorded identity (prevents PID recycling kill)
      return (
        observed.pgid === entry.pgid &&
        observed.startTime === entry.startTime &&
        observed.command === entry.command
      );
    }
    // Leader exited & was reaped, but PGID still exists -> only happens while descendants remain in PGID
    // (POSIX never reuses a PGID while any process still belongs to it)
    const members = await observeGroup(pgid);
    return members.length > 0;
  }
}

export interface EphemeralProcessGroupHandle {
  readonly stop: (timeoutMs?: number) => Promise<void>;
}

/**
 * Tracks a detached child process group without writing to disk and verifies
 * recorded member identity (pid, startTime, command) before signaling the group
 * after the leader exits, preventing accidental kills after PID/PGID reuse.
 */
export function trackEphemeralProcessGroup(child: ChildProcess): EphemeralProcessGroupHandle {
  const pgid = child.pid;
  const recordable =
    pgid !== undefined && (process.platform === "linux" || process.platform === "darwin");

  const recordedMembers = new Map<number, ProcessMemberIdentity>();
  const recordObserved = (list: ReadonlyArray<ObservedProcess>) => {
    for (const m of list) {
      if (m.zombie || m.pgid !== pgid) continue;
      recordedMembers.set(m.pid, {
        pid: m.pid,
        startTime: m.startTime,
        command: m.command,
      });
    }
  };

  let initPromise: Promise<void> = Promise.resolve();
  let exitRefreshPromise: Promise<void> | undefined;

  if (recordable && pgid !== undefined) {
    initPromise = (async () => {
      const leader = await observeProcess(pgid);
      if (leader && !leader.zombie && leader.pgid === pgid) {
        recordObserved([leader]);
      }
      const members = await observeGroup(pgid);
      recordObserved(members);
    })().catch(() => {});

    const refreshOnExit = () => {
      exitRefreshPromise ??= (async () => {
        if (!groupExists(pgid)) return;
        const surviving = await observeGroup(pgid);
        recordObserved(surviving);
      })().catch(() => {});
    };

    if (child.exitCode !== null || child.signalCode !== null) {
      refreshOnExit();
    } else {
      child.once("exit", refreshOnExit);
    }
  }

  let stopPromise: Promise<void> | undefined;
  const stop = (timeoutMs = DEFAULT_STOP_TIMEOUT_MS): Promise<void> => {
    stopPromise ??= (async () => {
      if (!recordable || pgid === undefined) {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        return;
      }
      await initPromise;
      if (child.exitCode === null && child.signalCode === null) {
        // Leader has not been reaped, so its PID/PGID cannot be recycled yet.
        await stopGroupGracefully(pgid, timeoutMs);
        return;
      }
      if (exitRefreshPromise) {
        await exitRefreshPromise;
      }
      if (!groupExists(pgid) || recordedMembers.size === 0) {
        return;
      }
      const current = await observeGroup(pgid);
      const verified = current.some((m) => {
        const rec = recordedMembers.get(m.pid);
        return (
          rec !== undefined &&
          m.pgid === pgid &&
          m.startTime === rec.startTime &&
          m.command === rec.command
        );
      });
      if (verified) {
        await stopGroupGracefully(pgid, timeoutMs);
      }
    })();
    return stopPromise;
  };

  return { stop };
}
