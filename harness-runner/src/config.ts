import * as os from "node:os";
import * as path from "node:path";

export interface RunnerConfig {
  readonly bettermostUrl: string;
  readonly runnerToken: string;
  readonly envId: string;
  readonly podName: string;
  readonly nodeName: string;
  readonly workspaceRoot: string;
  readonly codexBinaryPath: string;
  readonly codexHome?: string;
  readonly codexLaunchArgs: string;
  readonly stateDir: string;
  readonly idleTtlMs?: number;
  readonly deltaFlushMs: number;
  readonly heartbeatMs: number;
}

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function readEnv(env: NodeJS.ProcessEnv, ...keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = env[key]?.trim();
    if (val) {
      return val;
    }
  }
  return "";
}

function parsePositiveInt(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue?: number,
): number | undefined {
  const raw = env[key]?.trim();
  if (!raw) {
    return defaultValue;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${key} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const bettermostUrl = readEnv(env, "BETTERMOST_URL", "BETTERMOST_WSS_URL");
  if (!bettermostUrl) {
    throw new Error("BETTERMOST_URL (or BETTERMOST_WSS_URL) is required");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(bettermostUrl);
  } catch {
    throw new Error(`BETTERMOST_URL is not a valid URL: "${bettermostUrl}"`);
  }
  if (parsedUrl.protocol !== "ws:" && parsedUrl.protocol !== "wss:") {
    throw new Error(
      `BETTERMOST_URL must use ws:// or wss:// scheme, got "${parsedUrl.protocol}"`,
    );
  }

  const runnerToken = readEnv(env, "BETTERMOST_RUNNER_TOKEN");
  if (!runnerToken) {
    throw new Error("BETTERMOST_RUNNER_TOKEN is required");
  }

  const envId = readEnv(env, "BM_ENV_ID", "BETTERMOST_ENVIRONMENT_ID");
  const podName = readEnv(env, "BM_POD_NAME", "POD_NAME");
  const nodeName = readEnv(env, "BM_NODE_NAME", "NODE_NAME");

  const rawWorkspaceRoot =
    readEnv(env, "BETTERMOST_WORKSPACE_ROOT", "WORKSPACE_ROOT") || "/workspace";
  const workspaceRoot = path.resolve(expandHomePath(rawWorkspaceRoot));

  const codexBinaryPath = readEnv(env, "CODEX_BINARY_PATH") || "codex";
  const rawCodexHome = readEnv(env, "CODEX_HOME");
  const codexHome = rawCodexHome ? path.resolve(expandHomePath(rawCodexHome)) : undefined;
  const codexLaunchArgs = readEnv(env, "CODEX_LAUNCH_ARGS");

  const rawStateDir = readEnv(env, "HARNESS_STATE_DIR") || "~/.bettermost-runner";
  const stateDir = path.resolve(expandHomePath(rawStateDir));

  const idleTtlMs = parsePositiveInt(env, "HARNESS_IDLE_TTL_MS");
  const deltaFlushMs = parsePositiveInt(env, "HARNESS_DELTA_FLUSH_MS", 60)!;
  const heartbeatMs = parsePositiveInt(env, "HARNESS_HEARTBEAT_MS", 25_000)!;

  return {
    bettermostUrl,
    runnerToken,
    envId,
    podName,
    nodeName,
    workspaceRoot,
    codexBinaryPath,
    ...(codexHome ? { codexHome } : {}),
    codexLaunchArgs,
    stateDir,
    ...(idleTtlMs !== undefined ? { idleTtlMs } : {}),
    deltaFlushMs,
    heartbeatMs,
  };
}
