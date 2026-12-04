const EXACT_ALLOWED_ENV_VARS = new Set<string>([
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

const ALLOWED_ENV_PREFIXES: ReadonlyArray<string> = [
  "LC_",
  "XDG_",
  "OPENAI_",
  "CODEX_",
  "AZURE_OPENAI_",
  "AWS_",
];

const FORBIDDEN_ENV_PREFIXES: ReadonlyArray<string> = [
  "BETTERMOST_",
  "BM_",
  "HARNESS_",
];

function isAllowedEnvKey(key: string, extraAllowed?: ReadonlySet<string>): boolean {
  for (const forbidden of FORBIDDEN_ENV_PREFIXES) {
    if (key.startsWith(forbidden)) {
      return false;
    }
  }
  if (extraAllowed?.has(key)) {
    return true;
  }
  if (EXACT_ALLOWED_ENV_VARS.has(key)) {
    return true;
  }
  return ALLOWED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function buildCodexChildEnv(options: {
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly codexHome?: string;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
}): NodeJS.ProcessEnv {
  const source = options.sourceEnv ?? process.env;
  const extraSet = options.extraAllowedEnv ? new Set(options.extraAllowedEnv) : undefined;
  const out: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isAllowedEnvKey(key, extraSet)) {
      out[key] = value;
    }
  }

  if (options.codexHome) {
    out.CODEX_HOME = options.codexHome;
  }

  // Defense-in-depth: guarantee runner auth token is never present
  delete out.BETTERMOST_RUNNER_TOKEN;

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
