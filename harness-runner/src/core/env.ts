import * as path from "node:path";

const BASE_ALLOWED_ENV_VARS = new Set<string>([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "LANG",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NODE_OPTIONS",
  "EDITOR",
  "VISUAL",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_SSH_COMMAND",
  "SSH_AUTH_SOCK",
  "CI",
]);

const BASE_ALLOWED_ENV_PREFIXES: ReadonlyArray<string> = ["LC_", "XDG_"];

const FORBIDDEN_ENV_PREFIXES: ReadonlyArray<string> = [
  "BETTERMOST_",
  "BM_",
  "HARNESS_",
];

const ALWAYS_STRIPPED_ENV_VARS: ReadonlyArray<string> = [
  "BETTERMOST_RUNNER_TOKEN",
  "BETTERMOST_SERVER_URL",
  "BETTERMOST_URL",
  "BETTERMOST_WSS_URL",
];

/**
 * Comma-separated env keys the server marks for agent processes: the admin's shared env and
 * the keys of admin-defined secret templates. Each key still has to pass the forbidden-prefix
 * and always-stripped checks, so a tampered list cannot leak runner internals.
 */
export const AGENT_ENV_KEYS_ENV = "BETTERMOST_AGENT_ENV_KEYS";

/** Values-free JSON manifest of the admin-defined secret templates, passed to agents as is. */
export const SECRET_TEMPLATES_MANIFEST_ENV = "BETTERMOST_SECRET_TEMPLATES";

const AGENT_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

export function parseAgentEnvKeys(raw: string | undefined): Set<string> {
  const keys = new Set<string>();
  if (!raw) {
    return keys;
  }
  for (const part of raw.split(",")) {
    const key = part.trim();
    if (
      key.length === 0 ||
      key.length > 128 ||
      !AGENT_ENV_KEY_RE.test(key) ||
      isForbiddenEnvKey(key) ||
      ALWAYS_STRIPPED_ENV_VARS.includes(key)
    ) {
      continue;
    }
    keys.add(key);
  }
  return keys;
}

/**
 * Keys of the admin-defined secret templates, read from the manifest. Their values are user
 * credentials, so drivers that redact diagnostics should treat them as secrets.
 */
export function secretTemplateKeys(source: NodeJS.ProcessEnv = process.env): string[] {
  const raw = source[SECRET_TEMPLATES_MANIFEST_ENV];
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((entry: unknown) =>
        entry && typeof entry === "object" ? (entry as { key?: unknown }).key : undefined,
      )
      .filter((key): key is string => typeof key === "string" && AGENT_ENV_KEY_RE.test(key));
  } catch {
    return [];
  }
}

export interface SanitizedChildEnvOptions {
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly allowedVars?: ReadonlyArray<string>;
  readonly allowedPrefixes?: ReadonlyArray<string>;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly forbiddenVars?: ReadonlyArray<string>;
  readonly overrides?: Readonly<Record<string, string | undefined>>;
}

function isForbiddenEnvKey(key: string, extraForbidden?: ReadonlySet<string>): boolean {
  if (extraForbidden?.has(key)) {
    return true;
  }
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

const FORBIDDEN_EXTRA_PATH_PREFIXES: ReadonlyArray<string> = [
  "/workspace",
  "/proc",
  "/sys",
  "/dev",
  "/var/run/secrets",
  "/tmp",
];

function isSameOrChildPosixPath(candidate: string, base: string): boolean {
  return candidate === base || candidate.startsWith(`${base}/`);
}

function isValidExtraPathEntry(entry: string, workspaceRoot?: string): boolean {
  if (!entry || !entry.startsWith("/") || entry === "/") {
    return false;
  }
  if (entry.split("/").includes("..")) {
    return false;
  }
  if (path.posix.normalize(entry) !== entry) {
    return false;
  }
  for (let i = 0; i < entry.length; i++) {
    const code = entry.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
    const ch = entry[i];
    if (
      ch === "$" ||
      ch === " " ||
      ch === "\t" ||
      ch === "'" ||
      ch === '"' ||
      ch === "`" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|"
    ) {
      return false;
    }
  }
  for (const prefix of FORBIDDEN_EXTRA_PATH_PREFIXES) {
    if (isSameOrChildPosixPath(entry, prefix)) {
      return false;
    }
  }
  if (workspaceRoot && workspaceRoot.startsWith("/")) {
    const cleanWorkspace = path.posix.normalize(workspaceRoot);
    if (cleanWorkspace !== "/" && isSameOrChildPosixPath(entry, cleanWorkspace)) {
      return false;
    }
  }
  return true;
}

export function appendSanitizedExtraPath(
  basePath: string | undefined,
  rawExtraPath: string | undefined,
  workspaceRoot?: string,
): string | undefined {
  const trimmed = rawExtraPath?.trim();
  if (!trimmed) {
    return basePath;
  }

  const baseEntries = basePath ? basePath.split(":").filter((p) => p.length > 0) : [];
  const seen = new Set<string>(baseEntries);
  const appended: string[] = [];

  for (const seg of trimmed.split(":")) {
    if (!isValidExtraPathEntry(seg, workspaceRoot)) {
      continue;
    }
    if (seen.has(seg)) {
      continue;
    }
    seen.add(seg);
    appended.push(seg);
  }

  if (appended.length === 0) {
    return basePath;
  }
  return baseEntries.length > 0
    ? `${baseEntries.join(":")}:${appended.join(":")}`
    : appended.join(":");
}

export function buildSanitizedChildEnv(
  options: SanitizedChildEnvOptions = {},
): NodeJS.ProcessEnv {
  const source = options.sourceEnv ?? process.env;
  const allowedVarSet = options.allowedVars ? new Set(options.allowedVars) : undefined;
  const extraAllowedSet = options.extraAllowedEnv ? new Set(options.extraAllowedEnv) : undefined;
  const forbiddenVarSet = options.forbiddenVars ? new Set(options.forbiddenVars) : undefined;
  const extraPrefixes = options.allowedPrefixes ?? [];
  const agentEnvKeys = parseAgentEnvKeys(source[AGENT_ENV_KEYS_ENV]);

  const out: NodeJS.ProcessEnv = {};

  const manifest = source[SECRET_TEMPLATES_MANIFEST_ENV];
  if (manifest !== undefined && !forbiddenVarSet?.has(SECRET_TEMPLATES_MANIFEST_ENV)) {
    out[SECRET_TEMPLATES_MANIFEST_ENV] = manifest;
  }

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isForbiddenEnvKey(key, forbiddenVarSet)) continue;

    const allowed =
      BASE_ALLOWED_ENV_VARS.has(key) ||
      Boolean(allowedVarSet?.has(key)) ||
      Boolean(extraAllowedSet?.has(key)) ||
      agentEnvKeys.has(key) ||
      BASE_ALLOWED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      extraPrefixes.some((prefix) => key.startsWith(prefix));

    if (allowed) {
      out[key] = value;
    }
  }

  if (options.overrides) {
    for (const [key, value] of Object.entries(options.overrides)) {
      if (isForbiddenEnvKey(key, forbiddenVarSet)) continue;
      if (value === undefined) {
        delete out[key];
      } else {
        out[key] = value;
      }
    }
  }

  const mergedPath = appendSanitizedExtraPath(
    out.PATH,
    source.BETTERMOST_EXTRA_PATH,
    source.BETTERMOST_WORKSPACE_ROOT,
  );
  if (mergedPath !== undefined) {
    out.PATH = mergedPath;
  }

  // Defense-in-depth: guarantee internal runner secrets are never present in child env
  for (const stripped of ALWAYS_STRIPPED_ENV_VARS) {
    delete out[stripped];
  }

  return out;
}

export function parseLaunchArgs(raw?: string): string[] {
  const input = raw?.trim();
  if (!input) {
    return [];
  }

  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;

    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }

    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }

    current += ch;
  }

  if (current.length > 0) {
    args.push(current);
  }

  return args;
}
