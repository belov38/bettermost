import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PROBE_TIMEOUT_MS = 5_000;
const DARWIN_PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/;

export interface ListeningDescendantOptions {
  /** TCP ports owned by the harness daemon itself (e.g. `opencode serve`) to ignore. */
  readonly excludePorts?: ReadonlySet<number>;
}

/**
 * Parses `/proc/net/tcp` or `/proc/net/tcp6` content and returns socket inodes
 * in the `TCP_LISTEN` (`0A`) state whose local port is not in `excludePorts`.
 */
export function parseProcNetTcpListeners(
  content: string,
  excludePorts?: ReadonlySet<number>,
): Set<string> {
  const inodes = new Set<string>();
  const lines = content.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) {
      continue;
    }
    const cols = trimmed.split(/\s+/);
    // Format: sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode ...
    if (cols.length < 10) {
      continue;
    }
    if (cols[3] !== "0A") {
      continue;
    }
    const localAddr = cols[1];
    const inode = cols[9];
    if (!localAddr || !inode || inode === "0") {
      continue;
    }
    const colonIdx = localAddr.lastIndexOf(":");
    if (colonIdx === -1) {
      continue;
    }
    const port = Number.parseInt(localAddr.slice(colonIdx + 1), 16);
    if (!Number.isFinite(port) || port <= 0) {
      continue;
    }
    if (excludePorts?.has(port)) {
      continue;
    }
    inodes.add(inode);
  }
  return inodes;
}

/**
 * Parses `lsof -nP -iTCP -sTCP:LISTEN -F pn` output and returns whether any
 * listed process has a TCP listener on a port not in `excludePorts`.
 */
export function hasLsofListeningPort(
  stdout: string,
  candidatePids: ReadonlySet<number>,
  excludePorts?: ReadonlySet<number>,
): boolean {
  let currentPid: number | undefined;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const prefix = line[0];
    const value = line.slice(1);
    if (prefix === "p") {
      const pid = Number.parseInt(value, 10);
      currentPid = Number.isInteger(pid) ? pid : undefined;
      continue;
    }
    if (prefix === "n" && currentPid !== undefined && candidatePids.has(currentPid)) {
      // Name examples: "127.0.0.1:3000", "*:5173", "[::1]:8080"
      const colonIdx = value.lastIndexOf(":");
      if (colonIdx === -1) {
        continue;
      }
      const port = Number.parseInt(value.slice(colonIdx + 1), 10);
      if (Number.isFinite(port) && port > 0 && !excludePorts?.has(port)) {
        return true;
      }
    }
  }
  return false;
}

interface ProcNode {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly zombie: boolean;
}

function collectCandidatePids(
  nodes: ReadonlyArray<ProcNode>,
  rootPid: number,
  rootPgid: number,
): Set<number> {
  const childrenByPpid = new Map<number, number[]>();
  const liveNodes = new Map<number, ProcNode>();

  for (const node of nodes) {
    if (node.zombie) {
      continue;
    }
    liveNodes.set(node.pid, node);
    let children = childrenByPpid.get(node.ppid);
    if (!children) {
      children = [];
      childrenByPpid.set(node.ppid, children);
    }
    children.push(node.pid);
  }

  const candidates = new Set<number>();
  const queue: number[] = [];

  // Include all live processes in the daemon's process group (except rootPid itself).
  for (const node of liveNodes.values()) {
    if (node.pgid === rootPgid && node.pid !== rootPid) {
      if (!candidates.has(node.pid)) {
        candidates.add(node.pid);
        queue.push(node.pid);
      }
    }
  }

  // Include all descendants of rootPid (catches PTY-attached or setsid child servers).
  for (const directChild of childrenByPpid.get(rootPid) ?? []) {
    if (!candidates.has(directChild)) {
      candidates.add(directChild);
      queue.push(directChild);
    }
  }

  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const child of childrenByPpid.get(pid) ?? []) {
      if (!candidates.has(child)) {
        candidates.add(child);
        queue.push(child);
      }
    }
  }

  return candidates;
}

async function readLinuxProcNodes(): Promise<ProcNode[]> {
  let names: string[];
  try {
    names = await fs.readdir("/proc");
  } catch {
    return [];
  }

  const nodes: ProcNode[] = [];
  await Promise.all(
    names.map(async (name) => {
      if (!/^\d+$/.test(name)) {
        return;
      }
      const pid = Number(name);
      try {
        const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
        const closeIdx = stat.lastIndexOf(")");
        if (closeIdx === -1) {
          return;
        }
        const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
        const state = fields[0];
        const ppid = Number(fields[1]);
        const pgid = Number(fields[2]);
        if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid)) {
          return;
        }
        nodes.push({
          pid,
          ppid,
          pgid,
          zombie: state === "Z",
        });
      } catch {
        // Process exited during scan
      }
    }),
  );
  return nodes;
}

async function hasListeningDescendantLinux(
  rootPid: number,
  rootPgid: number,
  excludePorts?: ReadonlySet<number>,
): Promise<boolean> {
  const [tcp4, tcp6] = await Promise.all([
    fs.readFile("/proc/net/tcp", "utf8").catch(() => ""),
    fs.readFile("/proc/net/tcp6", "utf8").catch(() => ""),
  ]);

  const listeningInodes = parseProcNetTcpListeners(tcp4, excludePorts);
  for (const inode of parseProcNetTcpListeners(tcp6, excludePorts)) {
    listeningInodes.add(inode);
  }
  if (listeningInodes.size === 0) {
    return false;
  }

  const nodes = await readLinuxProcNodes();
  const candidates = collectCandidatePids(nodes, rootPid, rootPgid);
  if (candidates.size === 0) {
    return false;
  }

  for (const pid of candidates) {
    let fds: string[];
    try {
      fds = await fs.readdir(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = await fs.readlink(`/proc/${pid}/fd/${fd}`);
        if (target.startsWith("socket:[") && target.endsWith("]")) {
          const inode = target.slice("socket:[".length, -1);
          if (listeningInodes.has(inode)) {
            return true;
          }
        }
      } catch {
        // fd closed or inaccessible
      }
    }
  }

  return false;
}

async function hasListeningDescendantDarwin(
  rootPid: number,
  rootPgid: number,
  excludePorts?: ReadonlySet<number>,
): Promise<boolean> {
  let psOut: string;
  try {
    const res = await execFileAsync("/bin/ps", ["-eo", "pid=,ppid=,pgid=,stat="], {
      env: { ...process.env, LC_ALL: "C" },
      timeout: PROBE_TIMEOUT_MS,
    });
    psOut = res.stdout;
  } catch {
    return false;
  }

  const nodes: ProcNode[] = [];
  for (const line of psOut.split("\n")) {
    const match = DARWIN_PS_LINE_RE.exec(line);
    if (!match) {
      continue;
    }
    nodes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      zombie: match[4]!.startsWith("Z"),
    });
  }

  const candidates = collectCandidatePids(nodes, rootPid, rootPgid);
  if (candidates.size === 0) {
    return false;
  }

  try {
    const pidArg = [...candidates].join(",");
    const { stdout } = await execFileAsync(
      "lsof",
      ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn", "-a", "-p", pidArg],
      {
        env: { ...process.env, LC_ALL: "C" },
        timeout: PROBE_TIMEOUT_MS,
      },
    );
    return hasLsofListeningPort(stdout, candidates, excludePorts);
  } catch (err) {
    // lsof can exit non-zero if one of the listed PIDs exited mid-scan while still printing valid stdout.
    const partialStdout =
      typeof err === "object" && err !== null && "stdout" in err && typeof err.stdout === "string"
        ? err.stdout
        : "";
    if (partialStdout.length > 0) {
      return hasLsofListeningPort(partialStdout, candidates, excludePorts);
    }
    return false;
  }
}

/**
 * Checks whether a harness daemon process (`rootPid` / `rootPgid`) currently owns
 * any descendant or process-group member listening on a TCP port (such as an
 * agent-spawned dev server), ignoring any ports in `options.excludePorts`.
 *
 * Best-effort: returns `false` on unsupported platforms or transient probe errors
 * so idle session release is never permanently wedged.
 */
export async function hasListeningDescendantServer(
  rootPid: number | undefined,
  rootPgid: number,
  options?: ListeningDescendantOptions,
): Promise<boolean> {
  if (!rootPid || rootPid <= 0 || rootPgid <= 0) {
    return false;
  }
  if (process.platform === "linux") {
    return hasListeningDescendantLinux(rootPid, rootPgid, options?.excludePorts);
  }
  if (process.platform === "darwin") {
    return hasListeningDescendantDarwin(rootPid, rootPgid, options?.excludePorts);
  }
  return false;
}
