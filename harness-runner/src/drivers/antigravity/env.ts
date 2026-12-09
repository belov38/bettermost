// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ 7970cede136f, MIT License, Copyright (c) T3 Tools).
import * as fs from "node:fs";
import * as path from "node:path";

import { buildSanitizedChildEnv } from "../../core/env.js";

export type AntigravityAuthMethod = "oauth-personal" | "gemini-api-key" | "agent-platform";

export interface AntigravityManagedAuth {
  readonly method: AntigravityAuthMethod;
  readonly apiKey?: string;
}

/** Lives in GEMINI_HOME, mode 0600. JSON: `{"method": ..., "apiKey"?: ...}`. */
export const ANTIGRAVITY_MANAGED_AUTH_FILENAME = ".bettermost-auth.json";

const DEFAULT_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const DEFAULT_SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";

const AUTH_METHODS: ReadonlySet<string> = new Set([
  "oauth-personal",
  "gemini-api-key",
  "agent-platform",
]);

// Compared case-insensitively. Ambient credentials must never steer agy's auth choice.
const REMOVED_ENV_KEYS: ReadonlySet<string> = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GEMINI_HOME",
]);

export function resolveAntigravityHome(stateDir: string): string {
  return path.join(path.resolve(stateDir), "antigravity", "gemini");
}

export function readManagedAntigravityAuth(
  geminiHome: string,
): AntigravityManagedAuth | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      fs.readFileSync(path.join(geminiHome, ANTIGRAVITY_MANAGED_AUTH_FILENAME), "utf8"),
    );
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { method, apiKey } = parsed as { method?: unknown; apiKey?: unknown };
  if (typeof method !== "string" || !AUTH_METHODS.has(method)) return undefined;
  return {
    method: method as AntigravityAuthMethod,
    ...(typeof apiKey === "string" && apiKey.length > 0 ? { apiKey } : {}),
  };
}

export function buildAntigravityChildEnv(opts: {
  readonly geminiHome: string;
  readonly auth?: AntigravityManagedAuth;
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  /** Injectable for tests; defaults to `fs.existsSync`. */
  readonly exists?: (filePath: string) => boolean;
}): NodeJS.ProcessEnv {
  const source = opts.sourceEnv ?? process.env;
  const exists = opts.exists ?? fs.existsSync;

  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) filtered[key] = value;
  }

  const overrides: Record<string, string | undefined> = {
    GEMINI_HOME: opts.geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
    // Without SSH_CONNECTION agy falls back to the OS keychain when one exists.
    SSH_CONNECTION: filtered.SSH_CONNECTION || DEFAULT_SSH_CONNECTION,
  };

  if (
    filtered.SSL_CERT_FILE === undefined &&
    filtered.SSL_CERT_DIR === undefined &&
    exists(DEFAULT_CA_BUNDLE)
  ) {
    overrides.SSL_CERT_FILE = DEFAULT_CA_BUNDLE;
  }

  if (opts.auth?.apiKey) {
    if (opts.auth.method === "gemini-api-key") overrides.GEMINI_API_KEY = opts.auth.apiKey;
    else if (opts.auth.method === "agent-platform") overrides.GOOGLE_API_KEY = opts.auth.apiKey;
  }

  return buildSanitizedChildEnv({
    sourceEnv: filtered,
    extraAllowedEnv: ["SSH_CONNECTION", ...(opts.extraAllowedEnv ?? [])],
    overrides,
  });
}

export function antigravityAcpArgs(geminiHome: string, opts?: { login?: boolean }): string[] {
  const args = ["acp", "--gemini-dir", geminiHome, "--app-data-dir", "antigravity-acp"];
  if (opts?.login) args.push("--login");
  return args;
}
