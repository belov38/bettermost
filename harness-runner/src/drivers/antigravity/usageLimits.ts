// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) T3 Tools).
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

import { buildSanitizedChildEnv } from "../../core/env.js";
import {
  makeUnavailableUsageLimits,
  makeUsageLimitsSnapshot,
  makeUsageWindow,
} from "../../core/usageLimits.js";
import type {
  ProviderUsageLimitsSnapshot,
  ProviderUsageWindow,
  ProviderUsageWindowKind,
} from "../../protocol/types.js";
import type { AntigravityManagedAuth } from "./env.js";

const execFileAsync = promisify(execFile);

/** First Antigravity CLI release with `agy usage --json`. */
export const ANTIGRAVITY_USAGE_MIN_VERSION = [1, 5, 22] as const;
export const DEFAULT_ANTIGRAVITY_USAGE_TIMEOUT_MS = 8_000;
export const ANTIGRAVITY_USAGE_TEMP_DIR_NAME = ".usage-probe-tmp";
export const ANTIGRAVITY_USAGE_TEMP_PREFIX = "profile-";
export const DEFAULT_STALE_USAGE_PROFILE_MAX_AGE_MS = 5 * 60_000;
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;
const DEFAULT_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const DEFAULT_SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";

const activeUsageProfileDirs = new Set<string>();

const LEGACY_TOKEN_FILE = "antigravity-oauth-token";
const UNIFIED_TOKEN_FILE = `${LEGACY_TOKEN_FILE}-unified`;
const UNIFIED_SESSION_MARKER = `${UNIFIED_TOKEN_FILE}-session`;

export const ANTIGRAVITY_USAGE_UPDATE_MESSAGE =
  "Update Antigravity to 1.5.22 or newer to see limits.";
export const ANTIGRAVITY_USAGE_SIGN_IN_MESSAGE =
  "Sign in with Google to see Antigravity limits.";
export const ANTIGRAVITY_USAGE_API_KEY_MESSAGE =
  "API key connections do not have subscription usage limits.";
export const ANTIGRAVITY_USAGE_FAILED_MESSAGE =
  "Could not read Antigravity limits. Re-probe providers to retry.";

const REMOVED_ENV_KEYS: ReadonlySet<string> = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
]);

const WINDOW_SPECS: Readonly<
  Record<string, { readonly kind: ProviderUsageWindowKind; readonly label: string; readonly mins: number }>
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function isAntigravityUsageVersionSupported(version: string | undefined): boolean {
  if (!version) {
    return true;
  }
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    return true;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const [minMajor, minMinor, minPatch] = ANTIGRAVITY_USAGE_MIN_VERSION;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

function normalizeIsoResetTime(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const ms = Date.parse(raw);
  // Untouched Antigravity buckets report the Unix epoch (0); omit reset time until the window starts.
  if (!Number.isFinite(ms) || ms <= 0) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

/**
 * Parses `agy usage --json` output into a normalized snapshot with model-family grouping
 * and plain-language labels.
 */
export function parseAntigravityUsageOutput(
  stdout: string,
  checkedAt: string,
): ProviderUsageLimitsSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probe_failed",
      message: ANTIGRAVITY_USAGE_FAILED_MESSAGE,
    });
  }
  if (!isRecord(parsed) || parsed.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probe_failed",
      message: ANTIGRAVITY_USAGE_FAILED_MESSAGE,
    });
  }
  const command = isRecord(parsed.command) ? parsed.command : undefined;
  const data = command && command.name === "usage" && isRecord(command.data) ? command.data : undefined;
  const groups = data && Array.isArray(data.groups) ? data.groups : undefined;
  if (!groups) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probe_failed",
      message: ANTIGRAVITY_USAGE_FAILED_MESSAGE,
    });
  }

  const windows: ProviderUsageWindow[] = [];
  for (const rawGroup of groups) {
    if (!isRecord(rawGroup)) continue;
    const rawName = asString(rawGroup.name)?.trim();
    const cleanedGroupName = rawName?.replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    const buckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];

    for (const rawBucket of buckets) {
      if (!isRecord(rawBucket)) continue;
      const id = asString(rawBucket.id)?.trim();
      const fraction =
        typeof rawBucket.remaining_fraction === "number" ? rawBucket.remaining_fraction : undefined;
      if (!id || fraction === undefined || !Number.isFinite(fraction)) {
        continue;
      }

      const windowKey = asString(rawBucket.window)?.trim() ?? "";
      const spec = Object.hasOwn(WINDOW_SPECS, windowKey) ? WINDOW_SPECS[windowKey] : undefined;
      const family =
        cleanedGroupName ||
        (id.startsWith("gemini-")
          ? "Gemini"
          : id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const bucketName = asString(rawBucket.name)?.trim();
      const resetsAt = normalizeIsoResetTime(rawBucket.reset_time);

      const label =
        spec && family.toLowerCase() === "gemini"
          ? spec.label
          : `${family} ${spec?.kind ?? (bucketName || "quota")}`;

      windows.push(
        makeUsageWindow({
          id,
          kind: spec?.kind ?? "other",
          label,
          modelFamily: family,
          usedPercent: (1 - fraction) * 100,
          ...(resetsAt ? { resetsAt } : {}),
          ...(spec ? { windowDurationMins: spec.mins } : {}),
        }),
      );
    }
  }

  if (windows.length === 0) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probe_failed",
      message: "Antigravity did not return usable quota information.",
    });
  }

  return makeUsageLimitsSnapshot({
    checkedAt,
    windows,
    driverKind: "antigravity",
  });
}

export function buildAntigravityUsageEnv(opts: {
  readonly usageHome: string;
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
}): NodeJS.ProcessEnv {
  const source = opts.sourceEnv ?? process.env;
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) {
      filtered[key] = value;
    }
  }
  const overrides: Record<string, string | undefined> = {
    HOME: opts.usageHome,
    USERPROFILE: opts.usageHome,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    SSH_CONNECTION: filtered.SSH_CONNECTION || DEFAULT_SSH_CONNECTION,
  };
  if (filtered.SSL_CERT_FILE === undefined && filtered.SSL_CERT_DIR === undefined) {
    overrides.SSL_CERT_FILE = DEFAULT_CA_BUNDLE;
  }
  return buildSanitizedChildEnv({
    sourceEnv: filtered,
    extraAllowedEnv: ["SSH_CONNECTION", ...(opts.extraAllowedEnv ?? [])],
    overrides,
  });
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveActiveOAuthTokenFile(
  acpDir: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const allowUnified = ["", "1", "true", "on"].includes(
    (env.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
  if (
    allowUnified &&
    (await fileExists(path.join(acpDir, UNIFIED_SESSION_MARKER))) &&
    (await fileExists(path.join(acpDir, UNIFIED_TOKEN_FILE)))
  ) {
    return UNIFIED_TOKEN_FILE;
  }
  if (await fileExists(path.join(acpDir, LEGACY_TOKEN_FILE))) {
    return LEGACY_TOKEN_FILE;
  }
  return undefined;
}

export type AntigravityUsageExecFn = (
  executable: string,
  args: ReadonlyArray<string>,
  opts: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeout: number;
    readonly maxBuffer: number;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface ProbeAntigravityUsageOptions {
  readonly executable: string;
  readonly version?: string;
  readonly geminiHome: string;
  readonly auth?: AntigravityManagedAuth;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly staleProfileMaxAgeMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly execFn?: AntigravityUsageExecFn;
}

/**
 * Reclaims orphaned temporary Antigravity usage-probe profiles left behind by a
 * previously crashed/SIGKILL'd runner. Skips profiles currently active in this process.
 */
export async function cleanupStaleAntigravityUsageProfiles(
  geminiHome: string,
  opts?: { readonly maxAgeMs?: number; readonly now?: () => number },
): Promise<number> {
  const tempRoot = path.join(geminiHome, ANTIGRAVITY_USAGE_TEMP_DIR_NAME);
  let entries: string[];
  try {
    entries = await fs.readdir(tempRoot);
  } catch {
    return 0;
  }
  const maxAgeMs = Math.max(0, opts?.maxAgeMs ?? DEFAULT_STALE_USAGE_PROFILE_MAX_AGE_MS);
  const nowMs = (opts?.now ?? Date.now)();
  let removed = 0;
  for (const name of entries) {
    if (!name.startsWith(ANTIGRAVITY_USAGE_TEMP_PREFIX)) {
      continue;
    }
    const entryPath = path.join(tempRoot, name);
    if (activeUsageProfileDirs.has(entryPath)) {
      continue;
    }
    if (maxAgeMs > 0) {
      try {
        const st = await fs.stat(entryPath);
        if (nowMs - st.mtimeMs < maxAgeMs) {
          continue;
        }
      } catch {
        continue;
      }
    }
    try {
      await fs.rm(entryPath, { recursive: true, force: true });
      removed += 1;
    } catch {
      // best-effort cleanup
    }
  }
  return removed;
}

export async function probeAntigravityUsageLimits(
  opts: ProbeAntigravityUsageOptions,
): Promise<ProviderUsageLimitsSnapshot> {
  const checkedAt = new Date((opts.now ?? Date.now)()).toISOString();

  // API-key and Agent Platform sign-ins have no subscription quota.
  if (opts.auth && opts.auth.method !== "oauth-personal") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: ANTIGRAVITY_USAGE_API_KEY_MESSAGE,
    });
  }

  if (!isAntigravityUsageVersionSupported(opts.version)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: ANTIGRAVITY_USAGE_UPDATE_MESSAGE,
    });
  }

  const acpDir = path.join(opts.geminiHome, "antigravity-acp");
  const tokenFile = await resolveActiveOAuthTokenFile(acpDir, opts.baseEnv ?? process.env);
  if (!tokenFile) {
    // Do not fall through to any ambient host login outside the runner's managed profile.
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "access_denied",
      message: ANTIGRAVITY_USAGE_SIGN_IN_MESSAGE,
    });
  }

  const tempRoot = path.join(opts.geminiHome, ANTIGRAVITY_USAGE_TEMP_DIR_NAME);
  await fs.mkdir(tempRoot, { recursive: true, mode: 0o700 });
  await fs.chmod(tempRoot, 0o700).catch(() => {});
  await cleanupStaleAntigravityUsageProfiles(opts.geminiHome, {
    maxAgeMs: opts.staleProfileMaxAgeMs ?? DEFAULT_STALE_USAGE_PROFILE_MAX_AGE_MS,
    ...(opts.now ? { now: opts.now } : {}),
  });

  const usageHome = await fs.mkdtemp(path.join(tempRoot, ANTIGRAVITY_USAGE_TEMP_PREFIX));
  activeUsageProfileDirs.add(usageHome);
  try {
    await fs.chmod(usageHome, 0o700).catch(() => {});
    const cliDir = path.join(usageHome, ".gemini", "antigravity-cli");
    await fs.mkdir(cliDir, { recursive: true, mode: 0o700 });
    const destToken = path.join(cliDir, tokenFile);
    await fs.copyFile(path.join(acpDir, tokenFile), destToken);
    await fs.chmod(destToken, 0o600);
    if (tokenFile === UNIFIED_TOKEN_FILE) {
      await fs.writeFile(path.join(cliDir, UNIFIED_SESSION_MARKER), "", { mode: 0o600 });
    }

    const env = buildAntigravityUsageEnv({
      usageHome,
      ...(opts.baseEnv ? { sourceEnv: opts.baseEnv } : {}),
      ...(opts.extraAllowedEnv ? { extraAllowedEnv: opts.extraAllowedEnv } : {}),
    });

    const timeout = Math.max(500, opts.timeoutMs ?? DEFAULT_ANTIGRAVITY_USAGE_TIMEOUT_MS);
    const execImpl: AntigravityUsageExecFn =
      opts.execFn ??
      (async (exe, args, execOpts) => {
        const res = await execFileAsync(exe, [...args], {
          cwd: execOpts.cwd,
          env: execOpts.env,
          timeout: execOpts.timeout,
          killSignal: "SIGKILL",
          maxBuffer: execOpts.maxBuffer,
          encoding: "utf8",
          ...(execOpts.signal ? { signal: execOpts.signal } : {}),
        });
        return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      });

    try {
      const { stdout } = await execImpl(opts.executable, ["usage", "--json"], {
        cwd: usageHome,
        env,
        timeout,
        maxBuffer: MAX_USAGE_STDOUT_BYTES,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      return parseAntigravityUsageOutput(stdout, checkedAt);
    } catch (err) {
      const stderr =
        isRecord(err) && typeof err.stderr === "string"
          ? err.stderr
          : err instanceof Error
            ? err.message
            : String(err);

      if (/please sign in|not signed in|access.?denied|permission.?denied|unauthorized|forbidden/i.test(stderr)) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "access_denied",
          message: ANTIGRAVITY_USAGE_SIGN_IN_MESSAGE,
        });
      }
      if (/unexpected argument "usage"|unknown (?:command|subcommand) "usage"/i.test(stderr)) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: ANTIGRAVITY_USAGE_UPDATE_MESSAGE,
        });
      }
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probe_failed",
        message: ANTIGRAVITY_USAGE_FAILED_MESSAGE,
      });
    }
  } finally {
    activeUsageProfileDirs.delete(usageHome);
    await fs.rm(usageHome, { recursive: true, force: true }).catch(() => {});
  }
}
