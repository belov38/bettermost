import { buildSanitizedChildEnv, parseLaunchArgs } from "../../core/env.js";

const CODEX_ALLOWED_PREFIXES: ReadonlyArray<string> = [
  "OPENAI_",
  "CODEX_",
  "AZURE_OPENAI_",
  "AWS_",
];

export function buildCodexChildEnv(options: {
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly codexHome?: string;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
}): NodeJS.ProcessEnv {
  return buildSanitizedChildEnv({
    ...(options.sourceEnv ? { sourceEnv: options.sourceEnv } : {}),
    allowedPrefixes: CODEX_ALLOWED_PREFIXES,
    ...(options.extraAllowedEnv ? { extraAllowedEnv: options.extraAllowedEnv } : {}),
    ...(options.codexHome ? { overrides: { CODEX_HOME: options.codexHome } } : {}),
  });
}

export { parseLaunchArgs };
