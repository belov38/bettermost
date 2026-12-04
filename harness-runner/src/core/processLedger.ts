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

export interface ProcessLedgerEntry {
  readonly version: 1;
  readonly pgid: number;
  readonly pid: number;
  readonly startTime: string;
  readonly command: string;
  readonly stateDir: string;
  readonly owner: ProcessIdentity;
}

export interface TrackedProcessHandle {
  readonly child: ChildProcess;
  readonly pgid: number;
  readonly stop: (timeoutMs?: number) => Promise<void>;
  readonly untrack: () => Promise<void>;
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

async function observeLinux(pid: number, expectedGroup?: number): Promise<ObservedProcess | undefined> {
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

async function stopGroupGracefully(pgid: number, timeoutMs = DEFAULT_STOP_TIMEOUT_MS): Promise<void> {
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
      // Wait briefly for 'error' event to surface if spawn failed immediately
      await new Promise<void>((_, reject) => {
        child.once("error", reject);
      });
    }

    const pgid = child.pid!;
    const entryPath = path.join(this.directory, `${pgid}.json`);

    if (this.recordable && this.owner) {
      const observed = await observeProcess(pgid);
      if (observed && !observed.zombie) {
        const entry: ProcessLedgerEntry = {
          version: 1,
          pgid,
          pid: observed.pid,
          startTime: observed.startTime,
          command: observed.command,
          stateDir: this.stateDir,
          owner: this.owner,
        };
        await writeFileAtomically(entryPath, JSON.stringify(entry));
      }
    }

    const untrack = async (): Promise<void> => {
      try {
        await fs.rm(entryPath, { force: true });
      } catch {
        // ignore removal failure
      }
    };

    child.once("exit", () => {
      void untrack();
    });

    const stop = async (timeoutMs = DEFAULT_STOP_TIMEOUT_MS): Promise<void> => {
      if (this.recordable) {
        await stopGroupGracefully(pgid, timeoutMs);
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      await untrack();
    };

    return { child, pgid, stop, untrack };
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
          // Owner runner is still alive; never touch its children
          continue;
        }

        const target = await observeProcess(entry.pid);
        if (
          target &&
          !target.zombie &&
          target.pgid === entry.pgid &&
          target.startTime === entry.startTime &&
          target.command === entry.command
        ) {
          await stopGroupGracefully(entry.pgid);
          reapedCount++;
        }

        await fs.rm(entryPath, { force: true });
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
}
