import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import {
  parseAcpAgentsConfig,
  type AcpRegistryAgentConfig,
} from "./drivers/acpRegistry/config.js";
import { resolveBundledClaudeBinary } from "./drivers/claude/env.js";

export const DEFAULT_IDLE_SESSION_TTL_MS = 2 * 60 * 1000;
export const DEFAULT_WARM_THREAD_TTL_MS = 8 * 60 * 1000;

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
  readonly claudeBin: string;
  readonly claudeConfigDir: string;
  readonly opencodeBin: string;
  readonly opencodeHome: string;
  readonly opencodeServerUrl?: string;
  readonly opencodeStartTimeoutMs: number;
  readonly antigravityCliChannel: "pinned" | "latest";
  readonly antigravityBin?: string;
  readonly acpAgents?: ReadonlyArray<AcpRegistryAgentConfig>;
  readonly acpAgentsFile?: string;
  readonly acpRegistryManifestPath?: string;
  readonly acpAllowPackageRunners?: boolean;
  readonly acpDiscoverPath?: boolean;
  readonly autoUpdateProviders: boolean;
  readonly stateDir: string;
  readonly idleSessionTtlMs: number;
  readonly warmThreadTtlMs: number;
  readonly deltaFlushMs: number;
  readonly heartbeatMs: number;
  readonly allowInsecureWs: boolean;
  readonly backgroundCompactionEnabled: boolean;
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

function parseBool(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key]?.trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    (net.isIPv4(normalized) && normalized.startsWith("127."))
  );
}

function parseNonNegativeInt(
  env: NodeJS.ProcessEnv,
  keys: ReadonlyArray<string>,
): { readonly value: number; readonly key: string } | undefined {
  for (const key of keys) {
    const raw = env[key]?.trim();
    if (!raw) {
      continue;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`${key} must be a non-negative integer, got "${raw}"`);
    }
    return { value: parsed, key };
  }
  return undefined;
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

  const allowInsecureWs = parseBool(env, "BETTERMOST_ALLOW_INSECURE_WS");
  if (parsedUrl.protocol === "ws:" && !isLoopbackHost(parsedUrl.hostname) && !allowInsecureWs) {
    throw new Error(
      `Refusing plaintext ws:// connection to non-loopback host "${parsedUrl.hostname}"; use wss:// or set BETTERMOST_ALLOW_INSECURE_WS=true explicitly`,
    );
  }

  const runnerToken = readEnv(env, "BETTERMOST_RUNNER_TOKEN");
  if (!runnerToken) {
    throw new Error("BETTERMOST_RUNNER_TOKEN is required");
  }

  const envId = readEnv(env, "BM_ENV_ID", "BETTERMOST_ENVIRONMENT_ID");
  if (!envId) {
    throw new Error("BM_ENV_ID (or BETTERMOST_ENVIRONMENT_ID) is required");
  }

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

  const claudeBin =
    readEnv(env, "CLAUDE_BIN", "CLAUDE_BINARY_PATH") || resolveBundledClaudeBinary() || "claude";
  const rawClaudeConfigDir = readEnv(env, "CLAUDE_CONFIG_DIR");
  const claudeConfigDir = rawClaudeConfigDir
    ? path.resolve(expandHomePath(rawClaudeConfigDir))
    : path.join(stateDir, "claude");

  const opencodeBin = readEnv(env, "OPENCODE_BIN", "OPENCODE_BINARY_PATH") || "opencode";
  const rawOpencodeHome = readEnv(env, "OPENCODE_HOME");
  const opencodeHome = rawOpencodeHome
    ? path.resolve(expandHomePath(rawOpencodeHome))
    : path.join(stateDir, "opencode");
  const rawOpencodeServerUrl = readEnv(env, "OPENCODE_SERVER_URL");
  let opencodeServerUrl: string | undefined;
  if (rawOpencodeServerUrl) {
    let parsedOpenCodeUrl: URL;
    try {
      parsedOpenCodeUrl = new URL(rawOpencodeServerUrl);
    } catch {
      throw new Error(`OPENCODE_SERVER_URL is not a valid URL: "${rawOpencodeServerUrl}"`);
    }
    if (parsedOpenCodeUrl.protocol !== "http:" && parsedOpenCodeUrl.protocol !== "https:") {
      throw new Error(
        `OPENCODE_SERVER_URL must use http:// or https:// scheme, got "${parsedOpenCodeUrl.protocol}"`,
      );
    }
    opencodeServerUrl = rawOpencodeServerUrl.replace(/\/+$/, "");
  }
  const opencodeStartTimeoutMs = parsePositiveInt(env, "OPENCODE_START_TIMEOUT_MS", 15_000)!;

  const rawChannel = readEnv(env, "BM_ANTIGRAVITY_CLI_CHANNEL") || "pinned";
  if (rawChannel !== "pinned" && rawChannel !== "latest") {
    throw new Error(
      `BM_ANTIGRAVITY_CLI_CHANNEL must be "pinned" or "latest", got "${rawChannel}"`,
    );
  }
  const antigravityCliChannel: "pinned" | "latest" = rawChannel;
  const rawAntigravityBin = readEnv(env, "ANTIGRAVITY_BIN");
  const antigravityBin = rawAntigravityBin ? expandHomePath(rawAntigravityBin) : undefined;
  const autoUpdateProviders = parseBool(env, "BM_AUTO_UPDATE_PROVIDERS");

  const rawAcpAgents = readEnv(env, "BM_ACP_AGENTS");
  const acpAgents = rawAcpAgents ? parseAcpAgentsConfig(rawAcpAgents) : undefined;
  const rawAcpAgentsFile = readEnv(env, "BM_ACP_AGENTS_FILE");
  const acpAgentsFile = rawAcpAgentsFile
    ? path.resolve(expandHomePath(rawAcpAgentsFile))
    : undefined;
  const rawAcpRegistryManifest = readEnv(env, "BM_ACP_REGISTRY_MANIFEST");
  const acpRegistryManifestPath = rawAcpRegistryManifest
    ? path.resolve(expandHomePath(rawAcpRegistryManifest))
    : undefined;
  const acpAllowPackageRunners = parseBool(env, "BM_ACP_ALLOW_PACKAGE_RUNNERS");
  const acpDiscoverPath = parseBool(env, "BM_ACP_DISCOVER_PATH");

  const explicitIdleSessionTtl = parseNonNegativeInt(env, [
    "RUNNER_IDLE_SESSION_TTL_MS",
    "HARNESS_IDLE_TTL_MS",
  ]);
  const idleSessionTtlMs = explicitIdleSessionTtl?.value ?? DEFAULT_IDLE_SESSION_TTL_MS;
  const explicitWarmThreadTtl = parseNonNegativeInt(env, ["RUNNER_WARM_THREAD_TTL_MS"]);
  const warmThreadTtlMs =
    explicitWarmThreadTtl !== undefined
      ? explicitWarmThreadTtl.value
      : explicitIdleSessionTtl === undefined
        ? DEFAULT_WARM_THREAD_TTL_MS
        : 0;
  const deltaFlushMs = parsePositiveInt(env, "HARNESS_DELTA_FLUSH_MS", 60)!;
  const heartbeatMs = parsePositiveInt(env, "HARNESS_HEARTBEAT_MS", 25_000)!;
  const backgroundCompactionEnabled = parseBool(env, "BM_BACKGROUND_COMPACTION_ENABLED");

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
    claudeBin,
    claudeConfigDir,
    opencodeBin,
    opencodeHome,
    ...(opencodeServerUrl ? { opencodeServerUrl } : {}),
    opencodeStartTimeoutMs,
    antigravityCliChannel,
    ...(antigravityBin ? { antigravityBin } : {}),
    ...(acpAgents ? { acpAgents } : {}),
    ...(acpAgentsFile ? { acpAgentsFile } : {}),
    ...(acpRegistryManifestPath ? { acpRegistryManifestPath } : {}),
    ...(acpAllowPackageRunners ? { acpAllowPackageRunners } : {}),
    ...(acpDiscoverPath ? { acpDiscoverPath } : {}),
    autoUpdateProviders,
    stateDir,
    idleSessionTtlMs,
    warmThreadTtlMs,
    deltaFlushMs,
    heartbeatMs,
    allowInsecureWs,
    backgroundCompactionEnabled,
  };
}
