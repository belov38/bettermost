import {
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions as NodeSpawnOptions,
} from "node:child_process";
import type { Writable } from "node:stream";

import type {
  SpawnedProcess as ClaudeSpawnedProcess,
  SpawnOptions as ClaudeSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";

const DEFAULT_WATCH_KILL_GRACE_SECONDS = 5;

/**
 * Builds the POSIX shell wrapper used to launch Claude Code inside its own
 * detached process group with a crash-safe watcher.
 *
 * - fd 4 gates launch until the runner finishes wiring handlers / registration.
 * - The watcher ignores SIGTERM, prepends `/usr/bin:/bin` to `PATH` so an
 *   inherited workspace mount earlier in `PATH` cannot stall `sleep` before
 *   escalating to `SIGKILL`, and waits for EOF on fd 3 (held only by the runner).
 * - The shell `cd`s into the working directory inside the child so a hung mount
 *   cannot freeze the runner's event loop on `chdir`.
 */
export function buildClaudeGroupWatchScript(
  killGraceSeconds = DEFAULT_WATCH_KILL_GRACE_SECONDS,
): string {
  const grace = Math.max(1, Math.floor(killGraceSeconds));
  return [
    "read -r _ <&4 || exit 1",
    "exec 4<&-",
    `{ trap '' TERM; PATH=/usr/bin:/bin\${PATH:+:$PATH}; read -r _ <&3; kill -TERM 0; sleep ${grace}; kill -KILL 0; } </dev/null >/dev/null 2>&1 &`,
    'cd -P -- "$1" || exit 125',
    "shift",
    'exec "$@" 3<&-',
  ].join("\n");
}

export const CLAUDE_GROUP_WATCH_SCRIPT = buildClaudeGroupWatchScript();

export function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

export type SpawnNativeFn = (
  command: string,
  args: ReadonlyArray<string>,
  options: NodeSpawnOptions,
) => ChildProcess;

export interface SpawnClaudeProcessGroupHooks {
  readonly onStderr?: (chunk: string) => void;
  readonly onStderrClose?: () => void;
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  readonly register?: (pid: number) => (() => void) | undefined;
  readonly killGraceSeconds?: number;
  readonly spawn?: SpawnNativeFn;
}

export type ClaudeGroupChildProcess = ClaudeSpawnedProcess &
  Pick<ChildProcess, "pid" | "stdio" | "stderr"> & {
    readonly terminateGroup: (graceMs?: number) => void;
  };

function normalizeShellCwd(rawCwd: string | undefined): string {
  const cwd = rawCwd && rawCwd.length > 0 ? rawCwd : ".";
  if (cwd.startsWith("/") || cwd.startsWith("./") || cwd.startsWith("../")) {
    return cwd;
  }
  return `./${cwd}`;
}

function isWritableStream(stream: unknown): stream is Writable {
  return (
    typeof stream === "object" &&
    stream !== null &&
    "end" in stream &&
    typeof (stream as Writable).end === "function"
  );
}

/**
 * Spawns Claude Code in a detached POSIX process group with an fd-3 EOF watcher
 * that guarantees SIGTERM -> SIGKILL cleanup even if the runner crashes, a mount
 * in inherited PATH hangs, or the CLI ignores SIGTERM.
 */
export function spawnClaudeProcessGroup(
  options: ClaudeSpawnOptions,
  hooks: SpawnClaudeProcessGroupHooks = {},
): ClaudeGroupChildProcess {
  const spawnFn: SpawnNativeFn =
    hooks.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, [...args], opts));
  const script =
    hooks.killGraceSeconds !== undefined
      ? buildClaudeGroupWatchScript(hooks.killGraceSeconds)
      : CLAUDE_GROUP_WATCH_SCRIPT;
  const cwdArg = normalizeShellCwd(options.cwd);

  const child = spawnFn(
    "/bin/sh",
    ["-c", script, "bettermost-claude", cwdArg, options.command, ...options.args],
    {
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );

  const origKill = child.kill.bind(child);
  const watchPipe = child.stdio[3];
  const gatePipe = child.stdio[4];
  let forget: (() => void) | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let forceKillDeadline: number | undefined;
  let exited = false;

  if (watchPipe) {
    watchPipe.on("error", () => {
      // Ignore EPIPE / ECONNRESET when the child exits before fd 3 is closed.
    });
  }

  const closeWatchPipe = (): void => {
    try {
      watchPipe?.destroy();
    } catch {
      // ignore destroy errors
    }
  };

  const clearForceKillTimer = (): void => {
    if (forceKillTimer !== undefined) {
      clearTimeout(forceKillTimer);
      forceKillTimer = undefined;
      forceKillDeadline = undefined;
    }
  };

  const terminateGroup = (graceMs = (hooks.killGraceSeconds ?? DEFAULT_WATCH_KILL_GRACE_SECONDS) * 1_000): void => {
    if (exited || child.exitCode !== null || child.signalCode !== null) {
      closeWatchPipe();
      return;
    }
    closeWatchPipe();
    const pid = child.pid;
    if (pid && pid > 0) {
      if (!signalProcessGroup(pid, "SIGTERM")) {
        try {
          origKill("SIGTERM");
        } catch {
          // ignore
        }
      }
      const clampedGrace = Math.max(0, graceMs);
      const requestedDeadline = Date.now() + clampedGrace;
      if (clampedGrace === 0) {
        clearForceKillTimer();
        if (!signalProcessGroup(pid, "SIGKILL")) {
          try {
            origKill("SIGKILL");
          } catch {
            // ignore
          }
        }
      } else if (forceKillDeadline === undefined || requestedDeadline < forceKillDeadline) {
        clearForceKillTimer();
        forceKillDeadline = requestedDeadline;
        forceKillTimer = setTimeout(() => {
          forceKillTimer = undefined;
          forceKillDeadline = undefined;
          if (!exited && child.exitCode === null && child.signalCode === null) {
            if (!signalProcessGroup(pid, "SIGKILL")) {
              try {
                origKill("SIGKILL");
              } catch {
                // ignore
              }
            }
          }
        }, clampedGrace);
        forceKillTimer.unref?.();
      }
    } else {
      try {
        origKill("SIGKILL");
      } catch {
        // ignore
      }
    }
  };

  // Override child.kill so SDK termination signals the whole process group and
  // closes fd 3 so the watcher escalates to SIGKILL if the CLI traps SIGTERM.
  child.kill = ((signal?: NodeJS.Signals | number): boolean => {
    const pid = child.pid;
    if (signal === "SIGKILL" || signal === 9) {
      closeWatchPipe();
      clearForceKillTimer();
      if (pid && pid > 0 && signalProcessGroup(pid, "SIGKILL")) {
        return true;
      }
      return origKill("SIGKILL");
    }
    if (signal === undefined || signal === "SIGTERM" || signal === 15) {
      closeWatchPipe();
      if (pid && pid > 0 && signalProcessGroup(pid, "SIGTERM")) {
        return true;
      }
      return origKill(signal ?? "SIGTERM");
    }
    return origKill(signal);
  }) as ChildProcess["kill"];

  const onAbort = (): void => {
    terminateGroup();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  // Always drain stderr so a chatty CLI never blocks on a full pipe buffer.
  child.stderr
    ?.setEncoding("utf8")
    .on("data", (chunk: string) => {
      hooks.onStderr?.(chunk);
    })
    .once("close", () => {
      hooks.onStderrClose?.();
    });

  child.once("exit", (code, sig) => {
    exited = true;
    clearForceKillTimer();
    options.signal?.removeEventListener("abort", onAbort);
    closeWatchPipe();
    if (child.pid && child.pid > 0) {
      // Reap the watcher subshell and any surviving MCP/tool grandchildren.
      signalProcessGroup(child.pid, "SIGKILL");
    }
    try {
      forget?.();
    } catch {
      // ignore
    }
    hooks.onExit?.(code, sig);
  });

  child.once("error", () => {
    // Only drop timers/registration if the process never spawned or already exited;
    // an AbortError fires while a SIGTERM-ignoring child may still be alive.
    if (exited || child.pid === undefined) {
      clearForceKillTimer();
      options.signal?.removeEventListener("abort", onAbort);
      closeWatchPipe();
      try {
        forget?.();
      } catch {
        // ignore
      }
    }
  });

  const releaseGate = (pid: number): void => {
    if (!isWritableStream(gatePipe)) {
      return;
    }
    try {
      forget = hooks.register?.(pid);
      gatePipe.on("error", () => {
        if (!exited && child.exitCode === null && child.signalCode === null) {
          if (pid > 0) {
            signalProcessGroup(pid, "SIGKILL");
          } else {
            try {
              origKill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }
      });
      gatePipe.end("ready\n");
    } catch (err) {
      if (pid > 0) {
        signalProcessGroup(pid, "SIGKILL");
      } else {
        try {
          origKill("SIGKILL");
        } catch {
          // ignore
        }
      }
      gatePipe.destroy();
      throw err;
    }
  };

  if (child.pid !== undefined) {
    releaseGate(child.pid);
  } else {
    child.once("spawn", () => {
      try {
        releaseGate(child.pid ?? 0);
      } catch {
        // ignore spawn-time registration failure after SIGKILL
      }
    });
  }

  (child as unknown as { terminateGroup: (graceMs?: number) => void }).terminateGroup =
    terminateGroup;

  return child as unknown as ClaudeGroupChildProcess;
}
