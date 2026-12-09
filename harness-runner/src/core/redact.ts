const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer\s+)[^\s"',;]+/gi, "$1[REDACTED]"],
  [/\b(sk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{8,})\b/g, "[REDACTED]"],
  [/\b(AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED]"],
  [/(?<![A-Za-z0-9_-])(ya29\.[0-9A-Za-z._-]+)/g, "[REDACTED]"],
  [/([?&]code=)[^&\s"'#]+/gi, "$1[REDACTED]"],
  [/(?<![A-Za-z0-9_/-])(1\/\/[0-9A-Za-z._-]+)/g, "[REDACTED]"],
  [/(?<![A-Za-z0-9_/-])(4\/0[0-9A-Za-z._~-]+)/g, "[REDACTED]"],
  [/\b(ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, "[REDACTED]"],
  [/\b(bmrt_[A-Za-z0-9._-]{16,})\b/g, "[REDACTED]"],
  [/\b(bmlm_[A-Za-z0-9._-]{16,})\b/g, "[REDACTED]"],
  [/\b(bmr_[A-Za-z0-9]{16,})\b/g, "[REDACTED]"],
  [
    /\b((?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|BETTERMOST_RUNNER_TOKEN|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY)\s*[=:]\s*)[^\s"',;]+/gi,
    "$1[REDACTED]",
  ],
];

const SENSITIVE_KEY_RE =
  /(?:authorization|token|api[-_]?key|password|passwd|secret|cookie|credential)/i;

const globalKnownSecrets = new Set<string>();

export function registerKnownSecret(secret: string | undefined): void {
  const trimmed = secret?.trim();
  if (trimmed && trimmed.length >= 4) {
    globalKnownSecrets.add(trimmed);
  }
}

export function clearKnownSecrets(): void {
  globalKnownSecrets.clear();
}

export function getKnownSecrets(): ReadonlyArray<string> {
  return [...globalKnownSecrets];
}

export function redactSecrets(
  text: string,
  knownSecrets?: ReadonlyArray<string>,
): string {
  let out = text;

  const combinedSecrets = new Set<string>();
  for (const secret of globalKnownSecrets) {
    if (secret.length >= 4) {
      combinedSecrets.add(secret);
    }
  }
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (secret.length >= 4) {
        combinedSecrets.add(secret);
      }
    }
  }
  const sortedSecrets = [...combinedSecrets].sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactObject(
  value: unknown,
  knownSecrets?: ReadonlyArray<string>,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, knownSecrets);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSecrets(value.message, knownSecrets),
    };
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, knownSecrets, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactObject(val, knownSecrets, seen);
    }
  }
  return out;
}
