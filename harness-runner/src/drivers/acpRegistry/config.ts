// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as fs from "node:fs";
import * as path from "node:path";

import { buildSanitizedChildEnv, secretTemplateKeys } from "../../core/env.js";
import { isValidRegistryAgentId, type AcpRegistryDistributionPreference } from "./manifest.js";
import type { AcpQuirkProfile } from "./quirks.js";

const MAX_CONFIGURED_AGENTS = 32;
const MAX_ARGS = 64;
const MAX_ARG_LENGTH = 1_024;
const MAX_DISPLAY_NAME_LENGTH = 128;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const WINDOWS_SHELL_WRAPPER_RE = /\.(?:cmd|bat|com)$/iu;
const SENSITIVE_ENV_KEY_RE =
  /(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|AUTH)/iu;

/**
 * Dynamic linker / runtime injection / runner-internal keys that an ACP agent config
 * must never inject or override in child processes.
 */
const BLOCKED_CHILD_ENV_KEYS: ReadonlySet<string> = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "BETTERMOST_RUNNER_TOKEN",
]);

export interface AcpRegistryAgentConfig {
  /** Unique agent ID; reported as `instance_key` on `AgentProviderInstance`. */
  readonly id: string;
  readonly displayName: string;
  readonly source: "local" | "registry";
  /** For `source === "local"`, executable path or PATH binary name. */
  readonly command?: string;
  /** For `source === "registry"`, agent ID in the ACP Registry manifest (defaults to `id`). */
  readonly registryAgentId?: string;
  readonly distribution?: AcpRegistryDistributionPreference;
  /** Optional explicit local binary override for a registry agent. */
  readonly commandOverride?: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  /** Host env variable names explicitly allowed to pass through `buildSanitizedChildEnv`. */
  readonly allowedEnv: ReadonlyArray<string>;
  readonly enabled: boolean;
  readonly supportsPlanMode?: boolean;
  readonly supportsAttachments?: boolean;
  readonly quirks?: AcpQuirkProfile;
}

export interface WellKnownLocalAcpAgent {
  readonly id: string;
  readonly displayName: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly allowedEnv: ReadonlyArray<string>;
  readonly quirks: AcpQuirkProfile;
}

/**
 * Curated well-known ACP-compatible CLIs used ONLY when `discoverFromPath` is explicitly enabled.
 */
export const WELL_KNOWN_LOCAL_ACP_AGENTS: ReadonlyArray<WellKnownLocalAcpAgent> = [
  {
    id: "github-copilot-cli",
    displayName: "GitHub Copilot",
    command: "copilot",
    args: ["--acp"],
    allowedEnv: ["GITHUB_TOKEN", "GH_TOKEN", "COPILOT_GITHUB_TOKEN"],
    quirks: "copilot",
  },
  {
    id: "devin-cli",
    displayName: "Devin",
    command: "devin",
    args: ["acp"],
    allowedEnv: ["DEVIN_API_KEY"],
    quirks: "devin",
  },
  {
    id: "kimi-cli",
    displayName: "Kimi Code",
    command: "kimi",
    args: ["acp"],
    allowedEnv: ["KIMI_API_KEY", "MOONSHOT_API_KEY", "KIMI_HOME"],
    quirks: "kimi",
  },
  {
    id: "gemini-cli",
    displayName: "Gemini CLI",
    command: "gemini",
    args: ["--experimental-acp"],
    allowedEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    quirks: "gemini",
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a locally configured executable path or command name.
 * Rejects control characters, shell metacharacters, path traversal in relative names,
 * and Windows `.cmd`/`.bat` wrappers (mirroring T3 Code `validateLocalExecutable`).
 */
export function validateLocalExecutable(
  rawCommand: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const command = rawCommand.trim();
  if (command.length === 0 || command.length > MAX_ARG_LENGTH) {
    throw new Error("ACP executable command must be a non-empty bounded string");
  }
  if (/[\0\r\n]/u.test(command)) {
    throw new Error("ACP executable command must not contain control characters");
  }
  if (/[;&|`$<>]/u.test(command)) {
    throw new Error(`ACP executable command "${command}" contains forbidden shell metacharacters`);
  }
  if (platform === "win32" && WINDOWS_SHELL_WRAPPER_RE.test(command)) {
    throw new Error(
      `ACP executable "${command}" cannot be a Windows shell wrapper (.cmd/.bat/.com)`,
    );
  }
  const hasSeparator = command.includes("/") || command.includes("\\");
  if (hasSeparator) {
    const isAbsolute =
      path.isAbsolute(command) || (platform === "win32" && /^[a-zA-Z]:[\\/]/u.test(command));
    if (!isAbsolute) {
      throw new Error(
        `ACP executable "${command}" must be either an absolute path or a bare command name on PATH`,
      );
    }
  } else if (command === "." || command === "..") {
    throw new Error(`ACP executable "${command}" is invalid`);
  }
  return command;
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutableInPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  let validated: string;
  try {
    validated = validateLocalExecutable(command, platform);
  } catch {
    return undefined;
  }

  if (validated.includes("/") || validated.includes("\\")) {
    return isExecutableFile(validated, platform) ? validated : undefined;
  }

  const pathValue =
    platform === "win32"
      ? (env.PATH ??
        Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ??
        "")
      : (env.PATH ?? "");
  if (!pathValue) return undefined;

  const delimiter = platform === "win32" ? ";" : ":";
  const candidates =
    platform === "win32" && !validated.toLowerCase().endsWith(".exe")
      ? [validated, `${validated}.exe`]
      : [validated];

  for (const dir of pathValue.split(delimiter)) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) continue;
    for (const candidateName of candidates) {
      const fullPath = path.join(trimmedDir, candidateName);
      if (isExecutableFile(fullPath, platform)) {
        return fullPath;
      }
    }
  }
  return undefined;
}

function parseArgsField(raw: unknown, fieldName: string): ReadonlyArray<string> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ARGS) {
    throw new Error(`${fieldName} must be an array of at most ${MAX_ARGS} strings`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length > MAX_ARG_LENGTH || /\0/u.test(item)) {
      throw new Error(`${fieldName} contains an invalid argument`);
    }
    out.push(item);
  }
  return out;
}

function parseEnvField(raw: unknown, fieldName: string): Readonly<Record<string, string>> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    throw new Error(`${fieldName} must be a string map`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ENV_NAME_RE.test(key)) {
      throw new Error(`${fieldName} has invalid environment variable name "${key}"`);
    }
    if (BLOCKED_CHILD_ENV_KEYS.has(key.toUpperCase())) {
      throw new Error(`${fieldName} cannot set blocked environment variable "${key}"`);
    }
    if (typeof value !== "string" || value.length > 4_096 || /\0/u.test(value)) {
      throw new Error(`${fieldName}["${key}"] must be a bounded string`);
    }
    out[key] = value;
  }
  return out;
}

function parseAllowedEnvField(raw: unknown, fieldName: string): ReadonlyArray<string> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 64) {
    throw new Error(`${fieldName} must be an array of at most 64 variable names`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !ENV_NAME_RE.test(item)) {
      throw new Error(`${fieldName} contains invalid variable name "${String(item)}"`);
    }
    if (BLOCKED_CHILD_ENV_KEYS.has(item.toUpperCase())) {
      throw new Error(`${fieldName} cannot allow blocked variable "${item}"`);
    }
    out.push(item);
  }
  return out;
}

export function parseAcpAgentsConfig(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
): ReadonlyArray<AcpRegistryAgentConfig> {
  const parsed = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  if (!Array.isArray(parsed)) {
    throw new Error("BM_ACP_AGENTS must be a JSON array of agent configurations");
  }
  if (parsed.length > MAX_CONFIGURED_AGENTS) {
    throw new Error(`BM_ACP_AGENTS supports at most ${MAX_CONFIGURED_AGENTS} configured agents`);
  }

  const configs: AcpRegistryAgentConfig[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (!isRecord(entry)) {
      throw new Error(`BM_ACP_AGENTS[${i}] must be an object`);
    }
    if (!isValidRegistryAgentId(entry.id)) {
      throw new Error(
        `BM_ACP_AGENTS[${i}].id must match /^[a-z0-9][a-z0-9._-]{0,127}$/`,
      );
    }
    if (seenIds.has(entry.id)) {
      throw new Error(`BM_ACP_AGENTS contains duplicate agent id "${entry.id}"`);
    }
    seenIds.add(entry.id);

    const rawSource = entry.source;
    let source: "local" | "registry";
    if (rawSource === undefined) {
      source =
        typeof entry.command === "string" && entry.command.trim().length > 0
          ? "local"
          : "registry";
    } else if (rawSource === "local" || rawSource === "registry") {
      source = rawSource;
    } else {
      throw new Error(`BM_ACP_AGENTS[${i}].source must be "local" or "registry"`);
    }

    let command: string | undefined;
    if (source === "local") {
      if (typeof entry.command !== "string") {
        throw new Error(`BM_ACP_AGENTS[${i}] ("${entry.id}") with source="local" requires "command"`);
      }
      command = validateLocalExecutable(entry.command, platform);
    }

    let commandOverride: string | undefined;
    if (entry.commandOverride !== undefined) {
      if (typeof entry.commandOverride !== "string") {
        throw new Error(`BM_ACP_AGENTS[${i}].commandOverride must be a string`);
      }
      commandOverride = validateLocalExecutable(entry.commandOverride, platform);
    }

    let registryAgentId: string | undefined;
    if (source === "registry") {
      const candidateId = entry.registryAgentId ?? entry.id;
      if (!isValidRegistryAgentId(candidateId)) {
        throw new Error(`BM_ACP_AGENTS[${i}].registryAgentId is invalid`);
      }
      registryAgentId = candidateId;
    }

    const rawDist = entry.distribution;
    let distribution: AcpRegistryDistributionPreference | undefined;
    if (rawDist !== undefined) {
      if (rawDist !== "auto" && rawDist !== "binary" && rawDist !== "npx" && rawDist !== "uvx") {
        throw new Error(`BM_ACP_AGENTS[${i}].distribution must be auto|binary|npx|uvx`);
      }
      distribution = rawDist;
    }

    const rawDisplayName =
      typeof entry.displayName === "string" && entry.displayName.trim().length > 0
        ? entry.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
        : entry.id;

    const rawQuirks = entry.quirks;
    let quirks: AcpQuirkProfile | undefined;
    if (rawQuirks !== undefined) {
      if (
        rawQuirks !== "auto" &&
        rawQuirks !== "none" &&
        rawQuirks !== "devin" &&
        rawQuirks !== "copilot" &&
        rawQuirks !== "kimi" &&
        rawQuirks !== "gemini"
      ) {
        throw new Error(`BM_ACP_AGENTS[${i}].quirks is invalid`);
      }
      quirks = rawQuirks;
    }

    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      throw new Error(`BM_ACP_AGENTS[${i}].enabled must be a boolean`);
    }
    const enabled = entry.enabled ?? true;

    if (entry.supportsPlanMode !== undefined && typeof entry.supportsPlanMode !== "boolean") {
      throw new Error(`BM_ACP_AGENTS[${i}].supportsPlanMode must be a boolean`);
    }
    if (entry.supportsAttachments !== undefined && typeof entry.supportsAttachments !== "boolean") {
      throw new Error(`BM_ACP_AGENTS[${i}].supportsAttachments must be a boolean`);
    }

    configs.push({
      id: entry.id,
      displayName: rawDisplayName,
      source,
      ...(command ? { command } : {}),
      ...(registryAgentId ? { registryAgentId } : {}),
      ...(distribution ? { distribution } : {}),
      ...(commandOverride ? { commandOverride } : {}),
      args: parseArgsField(entry.args, `BM_ACP_AGENTS[${i}].args`),
      env: parseEnvField(entry.env, `BM_ACP_AGENTS[${i}].env`),
      allowedEnv: parseAllowedEnvField(entry.allowedEnv, `BM_ACP_AGENTS[${i}].allowedEnv`),
      enabled,
      ...(entry.supportsPlanMode !== undefined
        ? { supportsPlanMode: entry.supportsPlanMode }
        : {}),
      ...(entry.supportsAttachments !== undefined
        ? { supportsAttachments: entry.supportsAttachments }
        : {}),
      ...(quirks ? { quirks } : {}),
    });
  }

  return configs;
}

export function buildAcpRegistryChildEnv(opts: {
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly allowedEnv?: ReadonlyArray<string>;
  readonly distributionEnv?: Readonly<Record<string, string>>;
  readonly agentEnv?: Readonly<Record<string, string>>;
}): { readonly env: NodeJS.ProcessEnv; readonly knownSecrets: ReadonlyArray<string> } {
  const overrides: Record<string, string | undefined> = {};
  const secretSet = new Set<string>();

  const applySafe = (map?: Readonly<Record<string, string>>) => {
    if (!map) return;
    for (const [key, value] of Object.entries(map)) {
      if (!ENV_NAME_RE.test(key) || BLOCKED_CHILD_ENV_KEYS.has(key.toUpperCase())) {
        continue;
      }
      overrides[key] = value;
      if (SENSITIVE_ENV_KEY_RE.test(key) && value.length >= 4) {
        secretSet.add(value);
      }
    }
  };

  applySafe(opts.distributionEnv);
  applySafe(opts.agentEnv);

  const safeAllowed = (opts.allowedEnv ?? []).filter(
    (k) => ENV_NAME_RE.test(k) && !BLOCKED_CHILD_ENV_KEYS.has(k.toUpperCase()),
  );

  const source = opts.sourceEnv ?? process.env;
  for (const key of safeAllowed) {
    const val = source[key];
    if (typeof val === "string" && val.length >= 4 && SENSITIVE_ENV_KEY_RE.test(key)) {
      secretSet.add(val);
    }
  }

  // Template values reach the child through BETTERMOST_AGENT_ENV_KEYS whatever their names.
  for (const key of secretTemplateKeys(source)) {
    for (const val of [source[key], overrides[key]]) {
      if (typeof val === "string" && val.length >= 4) {
        secretSet.add(val);
      }
    }
  }

  const env = buildSanitizedChildEnv({
    sourceEnv: source,
    extraAllowedEnv: safeAllowed,
    overrides,
  });

  return {
    env,
    knownSecrets: [...secretSet],
  };
}
