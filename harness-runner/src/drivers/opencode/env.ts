import * as path from "node:path";

import { buildSanitizedChildEnv } from "../../core/env.js";

const OPENCODE_ALLOWED_PREFIXES: ReadonlyArray<string> = [
  "OPENCODE_",
  "OPENAI_",
  "ANTHROPIC_",
  "AZURE_OPENAI_",
  "AWS_",
  "GOOGLE_",
  "GEMINI_",
  "OPENROUTER_",
  "DEEPSEEK_",
  "GROQ_",
  "MISTRAL_",
  "XAI_",
];

export interface OpenCodeXdgDirs {
  readonly data: string;
  readonly config: string;
  readonly state: string;
  readonly cache: string;
}

export function resolveOpenCodeXdgDirs(opencodeHome: string): OpenCodeXdgDirs {
  const root = path.resolve(opencodeHome);
  return {
    data: path.join(root, "data"),
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    cache: path.join(root, "cache"),
  };
}

/**
 * Builds the sanitized child environment for OpenCode 1.x and 2.x servers.
 * - Sets both `OPENCODE_SERVER_PASSWORD` (1.x) and `OPENCODE_PASSWORD` (2.x) when a server password is provided.
 * - Maps persistent `OPENCODE_HOME` onto `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME`
 *   without mutating `HOME` so git/ssh/keychains stay intact while OpenCode state persists on the workspace PVC.
 */
export function buildOpenCodeChildEnv(options: {
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly opencodeHome?: string;
  readonly serverPassword?: string;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
}): NodeJS.ProcessEnv {
  const overrides: Record<string, string | undefined> = {};
  if (options.opencodeHome) {
    const root = path.resolve(options.opencodeHome);
    const xdg = resolveOpenCodeXdgDirs(root);
    overrides.OPENCODE_HOME = root;
    overrides.XDG_DATA_HOME = xdg.data;
    overrides.XDG_CONFIG_HOME = xdg.config;
    overrides.XDG_STATE_HOME = xdg.state;
    overrides.XDG_CACHE_HOME = xdg.cache;
  }
  if (options.serverPassword !== undefined) {
    overrides.OPENCODE_SERVER_PASSWORD = options.serverPassword;
    overrides.OPENCODE_PASSWORD = options.serverPassword;
  }

  return buildSanitizedChildEnv({
    ...(options.sourceEnv ? { sourceEnv: options.sourceEnv } : {}),
    allowedPrefixes: OPENCODE_ALLOWED_PREFIXES,
    ...(options.extraAllowedEnv ? { extraAllowedEnv: options.extraAllowedEnv } : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  });
}
