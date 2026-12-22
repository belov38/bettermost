import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const DIST_ENTRY = fileURLToPath(new URL("../../../dist/index.js", import.meta.url));

export const E2E_RUNNER_TOKEN = "e2e_runner_token_never_leak_0123456789";

export interface RunnerProcess {
  readonly child: ChildProcess;
  readonly stateDir: string;
  readonly workspaceRoot: string;
  stderr(): string;
  kill(signal?: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export interface StartRunnerOptions {
  readonly serverUrl: string;
  /** Root for workspace/state/home. Reuse with the same stateDir to simulate a restart. */
  readonly baseDir: string;
  readonly stateDir?: string;
  readonly env?: Record<string, string>;
}

/** Spawns the built runner (dist/index.js) against a test server. Requires `npm run build`. */
export async function startRunner(opts: StartRunnerOptions): Promise<RunnerProcess> {
  await fs.access(DIST_ENTRY).catch(() => {
    throw new Error(`${DIST_ENTRY} is missing; run \`npm run build\` before the e2e suite`);
  });
  const workspaceRoot = path.join(opts.baseDir, "ws");
  const stateDir = opts.stateDir ?? path.join(opts.baseDir, "state");
  const home = path.join(opts.baseDir, "home");
  await Promise.all([workspaceRoot, stateDir, home].map((d) => fs.mkdir(d, { recursive: true })));

  const child = spawn(process.execPath, [DIST_ENTRY], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      BETTERMOST_URL: opts.serverUrl,
      BETTERMOST_RUNNER_TOKEN: E2E_RUNNER_TOKEN,
      BM_ENV_ID: "env_e2e",
      BM_POD_NAME: "pod-e2e-0",
      BETTERMOST_WORKSPACE_ROOT: workspaceRoot,
      HARNESS_STATE_DIR: stateDir,
      CODEX_BINARY_PATH: "/nonexistent/codex-bin",
      CODEX_LAUNCH_ARGS: "",
      CLAUDE_BIN: "/nonexistent/claude-bin",
      OPENCODE_BIN: "/nonexistent/opencode-bin",
      ANTIGRAVITY_BIN: "/nonexistent/antigravity-bin",
      ...opts.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout?.resume();

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  return {
    child,
    stateDir,
    workspaceRoot,
    stderr: () => stderr,
    kill: async (signal = "SIGTERM") => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      return exited;
    },
  };
}
