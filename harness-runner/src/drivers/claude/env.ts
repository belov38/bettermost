import * as os from "node:os";
import * as path from "node:path";

import { expandHomePath } from "../../config.js";
import { buildSanitizedChildEnv } from "../../core/env.js";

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
  return buildSanitizedChildEnv({
    ...(options.sourceEnv ? { sourceEnv: options.sourceEnv } : {}),
    allowedPrefixes: CLAUDE_ALLOWED_PREFIXES,
    forbiddenVars: CLAUDE_FORBIDDEN_VARS,
    ...(options.extraAllowedEnv ? { extraAllowedEnv: options.extraAllowedEnv } : {}),
    overrides: {
      CLAUDE_CONFIG_DIR: configDir,
    },
  });
}
