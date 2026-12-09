import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { expandHomePath } from "../../config.js";
import { buildSanitizedChildEnv } from "../../core/env.js";

export const CLAUDE_MANAGED_API_KEY_FILENAME = ".bettermost-api-key";

export function readManagedClaudeApiKey(configDir: string): string | undefined {
  try {
    const keyPath = path.join(path.resolve(configDir), CLAUDE_MANAGED_API_KEY_FILENAME);
    const raw = fs.readFileSync(keyPath, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function detectMusl(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const report = process.report?.getReport() as
      { header?: { glibcVersionRuntime?: string } } | undefined;
    return report?.header?.glibcVersionRuntime === undefined;
  } catch {
    return false;
  }
}

/**
 * Locates the native `claude` executable shipped in the Agent SDK's platform
 * optional dependency. Mirrors the SDK's own resolution order.
 */
export function resolveBundledClaudeBinary(
  opts: {
    readonly platform?: NodeJS.Platform;
    readonly arch?: string;
    readonly preferMusl?: boolean;
    readonly resolve?: (id: string) => string;
  } = {},
): string | undefined {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const resolve = opts.resolve ?? createRequire(import.meta.url).resolve;
  const base = "@anthropic-ai/claude-agent-sdk";
  const candidates: string[] =
    platform === "linux"
      ? (opts.preferMusl ?? detectMusl())
        ? [`${base}-linux-${arch}-musl/claude`, `${base}-linux-${arch}/claude`]
        : [`${base}-linux-${arch}/claude`, `${base}-linux-${arch}-musl/claude`]
      : [`${base}-${platform}-${arch}/claude`];
  for (const id of candidates) {
    try {
      return resolve(id);
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

const CLAUDE_ALLOWED_PREFIXES: ReadonlyArray<string> = [
  "ANTHROPIC_",
  "CLAUDE_",
  "AWS_",
  "GOOGLE_",
  "VERTEX_",
  "CLOUD_ML_",
];

// Never forward nested-session guard or parent Claude CLI transport variables into child runs.
const CLAUDE_FORBIDDEN_VARS: ReadonlyArray<string> = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_SESSION_ID",
];

export function resolveClaudeConfigDir(options: {
  readonly claudeConfigDir?: string;
  readonly stateDir?: string;
  readonly sourceEnv?: NodeJS.ProcessEnv;
}): string {
  const explicit = options.claudeConfigDir?.trim();
  if (explicit) {
    return path.resolve(expandHomePath(explicit));
  }
  const inherited = (options.sourceEnv ?? process.env).CLAUDE_CONFIG_DIR?.trim();
  if (inherited) {
    return path.resolve(inherited);
  }
  const stateDir = options.stateDir?.trim();
  if (stateDir) {
    return path.resolve(expandHomePath(stateDir), "claude");
  }
  return path.resolve(path.join(os.homedir(), ".claude"));
}

/**
 * Builds the sanitized environment for Claude Agent SDK subprocesses.
 * Isolates Claude state via `CLAUDE_CONFIG_DIR` while deliberately leaving `HOME`
 * untouched so git, ssh, and OS keychains continue working.
 */
export function buildClaudeChildEnv(options: {
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly claudeConfigDir?: string;
  readonly stateDir?: string;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
}): NodeJS.ProcessEnv {
  const configDir = resolveClaudeConfigDir(options);
  const src = options.sourceEnv ?? process.env;
  const overrides: Record<string, string | undefined> = {
    CLAUDE_CONFIG_DIR: configDir,
    // Image-pinned binary: never self-update. Not covered by the allow-prefixes, so set via overrides.
    DISABLE_AUTOUPDATER: src.DISABLE_AUTOUPDATER ?? "1",
  };
  if (!src.ANTHROPIC_API_KEY?.trim() && !src.ANTHROPIC_AUTH_TOKEN?.trim()) {
    const managedKey = readManagedClaudeApiKey(configDir);
    if (managedKey) {
      overrides.ANTHROPIC_API_KEY = managedKey;
    }
  }
  return buildSanitizedChildEnv({
    ...(options.sourceEnv ? { sourceEnv: options.sourceEnv } : {}),
    allowedPrefixes: CLAUDE_ALLOWED_PREFIXES,
    forbiddenVars: CLAUDE_FORBIDDEN_VARS,
    ...(options.extraAllowedEnv ? { extraAllowedEnv: options.extraAllowedEnv } : {}),
    overrides,
  });
}
