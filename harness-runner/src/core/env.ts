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

export function buildSanitizedChildEnv(
  options: SanitizedChildEnvOptions = {},
): NodeJS.ProcessEnv {
  const source = options.sourceEnv ?? process.env;
  const allowedVarSet = options.allowedVars ? new Set(options.allowedVars) : undefined;
  const extraAllowedSet = options.extraAllowedEnv ? new Set(options.extraAllowedEnv) : undefined;
  const forbiddenVarSet = options.forbiddenVars ? new Set(options.forbiddenVars) : undefined;
  const extraPrefixes = options.allowedPrefixes ?? [];

  const out: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isForbiddenEnvKey(key, forbiddenVarSet)) continue;

    const allowed =
      BASE_ALLOWED_ENV_VARS.has(key) ||
      Boolean(allowedVarSet?.has(key)) ||
      Boolean(extraAllowedSet?.has(key)) ||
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
