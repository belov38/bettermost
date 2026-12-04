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

export function buildOpenCodeChildEnv(options: {
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly opencodeHome?: string;
  readonly serverPassword?: string;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
}): NodeJS.ProcessEnv {
  const overrides: Record<string, string | undefined> = {};
  if (options.opencodeHome) {
    overrides.OPENCODE_HOME = options.opencodeHome;
  }
  if (options.serverPassword !== undefined) {
    overrides.OPENCODE_SERVER_PASSWORD = options.serverPassword;
  }

  return buildSanitizedChildEnv({
    ...(options.sourceEnv ? { sourceEnv: options.sourceEnv } : {}),
    allowedPrefixes: OPENCODE_ALLOWED_PREFIXES,
    ...(options.extraAllowedEnv ? { extraAllowedEnv: options.extraAllowedEnv } : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  });
}
