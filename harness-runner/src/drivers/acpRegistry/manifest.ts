// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type AcpRegistryPlatformTarget =
  | "darwin-aarch64"
  | "darwin-x86_64"
  | "linux-aarch64"
  | "linux-x86_64"
  | "linux-aarch64-musl"
  | "linux-x86_64-musl"
  | "windows-aarch64"
  | "windows-x86_64";

export type AcpRegistryDistributionKind = "binary" | "npx" | "uvx";
export type AcpRegistryDistributionPreference = "auto" | AcpRegistryDistributionKind;
export type LinuxLibcKind = "gnu" | "musl";

export interface AcpRegistryBinaryTarget {
  readonly archive: string;
  readonly cmd: string;
  readonly sha256?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
}

export interface AcpRegistryPackageDistribution {
  readonly package: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
}

export interface AcpRegistryAgent {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly authors?: ReadonlyArray<string>;
  readonly license?: string;
  readonly website?: string;
  readonly repository?: string;
  readonly icon?: string;
  readonly distribution: {
    readonly binary?: Readonly<Record<string, AcpRegistryBinaryTarget>>;
    readonly npx?: AcpRegistryPackageDistribution;
    readonly uvx?: AcpRegistryPackageDistribution;
  };
}

export interface AcpRegistryIndex {
  readonly version: string;
  readonly agents: ReadonlyArray<AcpRegistryAgent>;
}

export interface ResolvedAcpRegistryDistribution {
  readonly kind: AcpRegistryDistributionKind;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly binaryTarget?: AcpRegistryBinaryTarget;
  readonly binaryPlatformKey?: string;
  readonly packageName?: string;
}

const MAX_AGENTS = 500;
const MAX_ARGS = 64;
const MAX_ARG_LENGTH = 1_024;
const MAX_ENV_ENTRIES = 64;
const MAX_METADATA_LENGTH = 256;
const MAX_URL_LENGTH = 2_048;

const AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u;
const SHA256_RE = /^[a-f0-9]{64}$/iu;
const EXACT_RUNNER_VERSION =
  "v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?";
const EXACT_NPX_PACKAGE_RE = new RegExp(
  `^(?:@[^/@\\s]+/[^@\\s]+|[a-z0-9][a-z0-9._-]*)@${EXACT_RUNNER_VERSION}$`,
  "iu",
);
const EXACT_UVX_PACKAGE_RE = new RegExp(
  `^[a-z0-9][a-z0-9._-]*(?:@|==)${EXACT_RUNNER_VERSION}$`,
  "iu",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidRegistryAgentId(value: unknown): value is string {
  return typeof value === "string" && AGENT_ID_RE.test(value);
}

export function isValidRegistryVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION_RE.test(value);
}

export function isValidHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL_LENGTH) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username.length === 0 &&
      parsed.password.length === 0
    );
  } catch {
    return false;
  }
}

export function isExactNpxPackageSpec(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    EXACT_NPX_PACKAGE_RE.test(value)
  );
}

export function isExactUvxPackageSpec(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    EXACT_UVX_PACKAGE_RE.test(value)
  );
}

/**
 * Normalizes a relative executable path inside an extracted registry archive,
 * rejecting absolute paths, drive letters, and "." / ".." traversal segments.
 */
export function normalizeRegistryCommandPath(command: string): ReadonlyArray<string> | undefined {
  const normalized = command.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (
    segments.length === 0 ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/u.test(normalized) ||
    segments.some((segment) => segment === "." || segment === "..")
  ) {
    return undefined;
  }
  return segments;
}

export function detectLinuxLibc(
  platform: NodeJS.Platform = process.platform,
  report?: { readonly header?: { readonly glibcVersionRuntime?: string } },
): LinuxLibcKind | undefined {
  if (platform !== "linux") {
    return undefined;
  }
  const resolvedReport =
    report ??
    (process.report?.getReport() as
      | { readonly header?: { readonly glibcVersionRuntime?: string } }
      | undefined);
  return resolvedReport?.header?.glibcVersionRuntime === undefined ? "musl" : "gnu";
}

export function resolveAcpRegistryPlatformTarget(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture | string,
  linuxLibc: LinuxLibcKind | undefined,
): AcpRegistryPlatformTarget | undefined {
  const os =
    platform === "darwin"
      ? "darwin"
      : platform === "linux"
        ? "linux"
        : platform === "win32"
          ? "windows"
          : undefined;
  const arch =
    architecture === "arm64" ? "aarch64" : architecture === "x64" ? "x86_64" : undefined;
  const libc = os === "linux" && linuxLibc === "musl" ? "-musl" : "";
  return os && arch ? (`${os}-${arch}${libc}` as AcpRegistryPlatformTarget) : undefined;
}

export function resolveAcpRegistryPlatformTargetCandidates(
  platformTarget: AcpRegistryPlatformTarget | undefined,
): ReadonlyArray<AcpRegistryPlatformTarget> {
  if (platformTarget === undefined) return [];
  // Windows 11 ARM can emulate x86_64 binaries when no native build exists.
  if (platformTarget === "windows-aarch64") {
    return ["windows-aarch64", "windows-x86_64"];
  }
  return [platformTarget];
}

function parseBoundedArgs(raw: unknown): ReadonlyArray<string> | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_ARGS) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length > MAX_ARG_LENGTH) {
      return undefined;
    }
    out.push(item);
  }
  return out;
}

function parseBoundedEnv(raw: unknown): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length > MAX_ENV_ENTRIES) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (
      key.length === 0 ||
      key.length > MAX_METADATA_LENGTH ||
      typeof value !== "string" ||
      value.length > MAX_ARG_LENGTH
    ) {
      return undefined;
    }
    out[key] = value;
  }
  return out;
}

function parseBinaryTarget(raw: unknown): AcpRegistryBinaryTarget | undefined {
  if (!isRecord(raw)) return undefined;
  if (!isValidHttpsUrl(raw.archive)) return undefined;
  if (typeof raw.cmd !== "string" || raw.cmd.length === 0 || raw.cmd.length > MAX_ARG_LENGTH) {
    return undefined;
  }
  if (normalizeRegistryCommandPath(raw.cmd) === undefined) {
    return undefined;
  }
  if (raw.sha256 !== undefined && (typeof raw.sha256 !== "string" || !SHA256_RE.test(raw.sha256))) {
    return undefined;
  }
  const args = raw.args !== undefined ? parseBoundedArgs(raw.args) : undefined;
  if (raw.args !== undefined && args === undefined) return undefined;
  const env = raw.env !== undefined ? parseBoundedEnv(raw.env) : undefined;
  if (raw.env !== undefined && env === undefined) return undefined;
  return {
    archive: raw.archive,
    cmd: raw.cmd,
    ...(typeof raw.sha256 === "string" ? { sha256: raw.sha256 } : {}),
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
  };
}

function parsePackageDistribution(
  raw: unknown,
  kind: "npx" | "uvx",
): AcpRegistryPackageDistribution | undefined {
  if (!isRecord(raw)) return undefined;
  const validSpec =
    kind === "npx" ? isExactNpxPackageSpec(raw.package) : isExactUvxPackageSpec(raw.package);
  if (!validSpec) return undefined;
  const args = raw.args !== undefined ? parseBoundedArgs(raw.args) : undefined;
  if (raw.args !== undefined && args === undefined) return undefined;
  const env = raw.env !== undefined ? parseBoundedEnv(raw.env) : undefined;
  if (raw.env !== undefined && env === undefined) return undefined;
  return {
    package: raw.package as string,
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
  };
}

export function parseAcpRegistryAgent(raw: unknown): AcpRegistryAgent | undefined {
  if (!isRecord(raw)) return undefined;
  if (!isValidRegistryAgentId(raw.id)) return undefined;
  if (typeof raw.name !== "string" || raw.name.trim().length === 0 || raw.name.length > 160) {
    return undefined;
  }
  if (!isValidRegistryVersion(raw.version)) return undefined;
  if (typeof raw.description !== "string" || raw.description.length > 1_024) return undefined;
  if (!isRecord(raw.distribution)) return undefined;

  let binary: Record<string, AcpRegistryBinaryTarget> | undefined;
  if (raw.distribution.binary !== undefined) {
    if (!isRecord(raw.distribution.binary)) return undefined;
    binary = {};
    for (const [targetKey, entry] of Object.entries(raw.distribution.binary)) {
      const parsedTarget = parseBinaryTarget(entry);
      if (parsedTarget) {
        binary[targetKey] = parsedTarget;
      }
    }
    if (Object.keys(binary).length === 0) {
      binary = undefined;
    }
  }

  const npx =
    raw.distribution.npx !== undefined
      ? parsePackageDistribution(raw.distribution.npx, "npx")
      : undefined;
  const uvx =
    raw.distribution.uvx !== undefined
      ? parsePackageDistribution(raw.distribution.uvx, "uvx")
      : undefined;

  if (!binary && !npx && !uvx) {
    return undefined;
  }

  const authors =
    Array.isArray(raw.authors) &&
    raw.authors.length <= 16 &&
    raw.authors.every((a) => typeof a === "string" && a.length <= MAX_METADATA_LENGTH)
      ? (raw.authors as string[])
      : undefined;

  return {
    id: raw.id,
    name: raw.name.trim(),
    version: raw.version,
    description: raw.description,
    ...(authors ? { authors } : {}),
    ...(typeof raw.license === "string" && raw.license.length <= 128
      ? { license: raw.license }
      : {}),
    ...(isValidHttpsUrl(raw.website) ? { website: raw.website } : {}),
    ...(isValidHttpsUrl(raw.repository) ? { repository: raw.repository } : {}),
    ...(isValidHttpsUrl(raw.icon) ? { icon: raw.icon } : {}),
    distribution: {
      ...(binary ? { binary } : {}),
      ...(npx ? { npx } : {}),
      ...(uvx ? { uvx } : {}),
    },
  };
}

export function parseAcpRegistryManifest(raw: unknown): AcpRegistryIndex {
  if (!isRecord(raw)) {
    throw new Error("ACP Registry manifest must be a JSON object");
  }
  if (!isValidRegistryVersion(raw.version)) {
    throw new Error("ACP Registry manifest has missing or invalid version");
  }
  if (!Array.isArray(raw.agents) || raw.agents.length > MAX_AGENTS) {
    throw new Error(`ACP Registry manifest agents must be an array of at most ${MAX_AGENTS} items`);
  }
  const agents: AcpRegistryAgent[] = [];
  const seenIds = new Set<string>();
  for (const candidate of raw.agents) {
    const parsed = parseAcpRegistryAgent(candidate);
    if (!parsed || seenIds.has(parsed.id)) {
      continue;
    }
    seenIds.add(parsed.id);
    agents.push(parsed);
  }
  return { version: raw.version, agents };
}

export async function loadLocalAcpRegistryManifest(
  manifestPath: string,
): Promise<AcpRegistryIndex> {
  const rawText = await fs.readFile(manifestPath, "utf8");
  const parsedJson = JSON.parse(rawText) as unknown;
  return parseAcpRegistryManifest(parsedJson);
}

/**
 * Resolves the preferred distribution for an ACP Registry agent on the current host.
 * Adapted from T3 Code commit b60cbfc74d: on musl Linux, selects `-musl` binaries strictly
 * (never silently executing a glibc binary on musl), falling back to the base target only
 * when `commandOverride` is true so args/env metadata can still be reused.
 */
export function resolveAcpRegistryDistribution(input: {
  readonly agent: AcpRegistryAgent;
  readonly preference: AcpRegistryDistributionPreference;
  readonly platformTarget: AcpRegistryPlatformTarget | undefined;
  readonly commandOverride?: boolean;
}): ResolvedAcpRegistryDistribution | undefined {
  const { agent, platformTarget } = input;
  let binaryEntry: { readonly key: string; readonly target: AcpRegistryBinaryTarget } | undefined;
  for (const candidate of resolveAcpRegistryPlatformTargetCandidates(platformTarget)) {
    const keys = input.commandOverride
      ? [candidate, candidate.replace("-musl", "")]
      : [candidate];
    for (const key of keys) {
      const target = agent.distribution.binary?.[key];
      if (target) {
        binaryEntry = { key, target };
        break;
      }
    }
    if (binaryEntry) break;
  }

  const order: ReadonlyArray<AcpRegistryDistributionKind> =
    input.preference === "auto" ? ["binary", "npx", "uvx"] : [input.preference];

  for (const kind of order) {
    if (kind === "binary" && binaryEntry) {
      return {
        kind,
        args: binaryEntry.target.args ?? [],
        env: binaryEntry.target.env ?? {},
        binaryTarget: binaryEntry.target,
        binaryPlatformKey: binaryEntry.key,
      };
    }
    if (kind === "npx" && agent.distribution.npx) {
      return {
        kind,
        args: agent.distribution.npx.args ?? [],
        env: agent.distribution.npx.env ?? {},
        packageName: agent.distribution.npx.package,
      };
    }
    if (kind === "uvx" && agent.distribution.uvx) {
      return {
        kind,
        args: agent.distribution.uvx.args ?? [],
        env: agent.distribution.uvx.env ?? {},
        packageName: agent.distribution.uvx.package,
      };
    }
  }
  return undefined;
}

/**
 * Resolves a pre-installed managed registry binary under `<toolsDir>/<agentId>/<version>/<platformKey>/<cmd>`
 * while enforcing strict containment within the install root.
 */
export async function resolveManagedRegistryBinaryPath(input: {
  readonly toolsDir: string;
  readonly agent: AcpRegistryAgent;
  readonly platformKey: string;
  readonly binaryTarget: AcpRegistryBinaryTarget;
}): Promise<string | undefined> {
  const segments = normalizeRegistryCommandPath(input.binaryTarget.cmd);
  if (!segments) return undefined;
  const installRoot = path.resolve(
    input.toolsDir,
    input.agent.id,
    encodeURIComponent(input.agent.version),
    input.platformKey,
  );
  const candidate = path.resolve(installRoot, ...segments);
  const rel = path.relative(installRoot, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  try {
    const [realRoot, realCandidate] = await Promise.all([
      fs.realpath(installRoot),
      fs.realpath(candidate),
    ]);
    const realRel = path.relative(realRoot, realCandidate);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return undefined;
    }
    const stat = await fs.stat(realCandidate);
    if (!stat.isFile()) return undefined;
    return realCandidate;
  } catch {
    return undefined;
  }
}

export function buildRegistryLaunchIdentity(input: {
  readonly version?: string | null;
  readonly distributionKind: AcpRegistryDistributionKind | "local";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly displayName?: string;
  readonly supportsPlanMode?: boolean;
  readonly supportsAttachments?: boolean;
  readonly packageName?: string;
  readonly binaryTarget?: AcpRegistryBinaryTarget;
}): string {
  const envHash = crypto.createHash("sha256");
  const envEntries = Object.entries(input.env ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, v] of envEntries) {
    envHash.update(k);
    envHash.update("\0");
    envHash.update(v);
    envHash.update("\0");
  }
  return JSON.stringify({
    version: input.version ?? null,
    kind: input.distributionKind,
    command: input.command,
    args: input.args,
    ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
    ...(input.supportsPlanMode !== undefined ? { supportsPlanMode: input.supportsPlanMode } : {}),
    ...(input.supportsAttachments !== undefined
      ? { supportsAttachments: input.supportsAttachments }
      : {}),
    ...(input.packageName ? { packageName: input.packageName } : {}),
    ...(input.binaryTarget
      ? {
          archive: input.binaryTarget.archive,
          cmd: input.binaryTarget.cmd,
          sha256: input.binaryTarget.sha256 ?? null,
        }
      : {}),
    envSha256: envHash.digest("hex"),
  });
}
