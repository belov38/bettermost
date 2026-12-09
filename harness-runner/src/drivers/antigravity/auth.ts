// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ 7970cede136f, MIT License, Copyright (c) T3 Tools).
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { atomicWriteFile0600 } from "../../core/authOwnership.js";
import { registerKnownSecret } from "../../core/redact.js";
import {
  ANTIGRAVITY_MANAGED_AUTH_FILENAME,
  type AntigravityManagedAuth,
} from "./env.js";

export const ANTIGRAVITY_AUTHORIZE_ORIGIN = "https://accounts.google.com";
export const ANTIGRAVITY_AUTHORIZE_HOST = "accounts.google.com";
export const ANTIGRAVITY_AUTHORIZE_PATHNAME = "/o/oauth2/auth";
export const ANTIGRAVITY_CALLBACK_ORIGIN = "https://antigravity.google";
export const ANTIGRAVITY_CALLBACK_HOST = "antigravity.google";
export const ANTIGRAVITY_CALLBACK_PATHNAME = "/oauth-callback";
export const ANTIGRAVITY_CALLBACK_REDIRECT_URI = "https://antigravity.google/oauth-callback";

const ANTIGRAVITY_BARE_CODE_RE = /^[\w./~-]{1,2048}$/;
const MAX_STATE_LENGTH = 512;
const MAX_CODE_LENGTH = 2048;

// Reject CR, LF, NUL, and any control chars other than horizontal space/tab (which are trimmed at edges only).
// eslint-disable-next-line no-control-regex
const DISALLOWED_RAW_CONTROL_RE = /[\r\n\u0000-\u0008\u000b-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f]/;

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extracts raw authority and pathname from an HTTPS URL string before WHATWG normalization
 * so explicit default ports (:443), userinfo, or dot-segment paths (/v2/../auth) are rejected.
 */
function hasStrictHttpsAuthorityAndPath(
  trimmedUrl: string,
  expectedHost: string,
  expectedPathname: string,
): boolean {
  const schemeEnd = trimmedUrl.indexOf("://");
  if (schemeEnd === -1) {
    return false;
  }
  const scheme = trimmedUrl.slice(0, schemeEnd).toLowerCase();
  if (scheme !== "https") {
    return false;
  }
  const rest = trimmedUrl.slice(schemeEnd + 3);
  const pathStart = rest.indexOf("/");
  if (pathStart === -1) {
    return false;
  }
  const rawAuthority = rest.slice(0, pathStart);
  if (rawAuthority.toLowerCase() !== expectedHost) {
    return false;
  }
  const afterAuthority = rest.slice(pathStart);
  const queryIdx = afterAuthority.indexOf("?");
  const hashIdx = afterAuthority.indexOf("#");
  let pathEnd = afterAuthority.length;
  if (queryIdx !== -1 && queryIdx < pathEnd) pathEnd = queryIdx;
  if (hashIdx !== -1 && hashIdx < pathEnd) pathEnd = hashIdx;
  const rawPathname = afterAuthority.slice(0, pathEnd);
  return rawPathname === expectedPathname;
}

export interface ParsedAgyAuthorizeUrl {
  readonly authorizeUrl: string;
  readonly state: string;
}

export function parseAgyCodeAuthorizeUrl(raw: string): ParsedAgyAuthorizeUrl | undefined {
  if (typeof raw !== "string" || DISALLOWED_RAW_CONTROL_RE.test(raw)) {
    return undefined;
  }
  const trimmed = raw.replace(/^[ \t]+|[ \t]+$/g, "");
  if (!trimmed || trimmed.includes("#") || WHITESPACE_OR_CONTROL_RE.test(trimmed)) {
    return undefined;
  }
  if (
    !hasStrictHttpsAuthorityAndPath(
      trimmed,
      ANTIGRAVITY_AUTHORIZE_HOST,
      ANTIGRAVITY_AUTHORIZE_PATHNAME,
    )
  ) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== ANTIGRAVITY_AUTHORIZE_ORIGIN ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== ANTIGRAVITY_AUTHORIZE_PATHNAME
  ) {
    return undefined;
  }

  const states = parsed.searchParams.getAll("state");
  const responseTypes = parsed.searchParams.getAll("response_type");
  const redirectUris = parsed.searchParams.getAll("redirect_uri");
  if (states.length !== 1 || responseTypes.length !== 1 || redirectUris.length !== 1) {
    return undefined;
  }

  const state = states[0] ?? "";
  if (
    state.length < 1 ||
    state.length > MAX_STATE_LENGTH ||
    WHITESPACE_OR_CONTROL_RE.test(state)
  ) {
    return undefined;
  }
  if (responseTypes[0] !== "code") {
    return undefined;
  }
  if (redirectUris[0] !== ANTIGRAVITY_CALLBACK_REDIRECT_URI) {
    return undefined;
  }

  return {
    authorizeUrl: parsed.toString(),
    state,
  };
}

export function agyLoginResponse(
  pending: { readonly state: string },
  pasted: string,
): string | undefined {
  if (
    typeof pasted !== "string" ||
    typeof pending?.state !== "string" ||
    pending.state.length < 1 ||
    pending.state.length > MAX_STATE_LENGTH
  ) {
    return undefined;
  }
  // Reject newlines and control characters BEFORE trimming so multi-line or trailing-newline input is refused.
  if (DISALLOWED_RAW_CONTROL_RE.test(pasted)) {
    return undefined;
  }
  const trimmed = pasted.replace(/^[ \t]+|[ \t]+$/g, "");
  if (!trimmed || WHITESPACE_OR_CONTROL_RE.test(trimmed)) {
    return undefined;
  }

  // Case 1: bare authorization code
  if (ANTIGRAVITY_BARE_CODE_RE.test(trimmed)) {
    return trimmed;
  }

  // Case 2: full Antigravity OAuth callback URL
  if (
    trimmed.includes("#") ||
    !hasStrictHttpsAuthorityAndPath(
      trimmed,
      ANTIGRAVITY_CALLBACK_HOST,
      ANTIGRAVITY_CALLBACK_PATHNAME,
    )
  ) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== ANTIGRAVITY_CALLBACK_ORIGIN ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== ANTIGRAVITY_CALLBACK_PATHNAME
  ) {
    return undefined;
  }

  if (parsed.searchParams.getAll("error").length > 0) {
    return undefined;
  }

  const states = parsed.searchParams.getAll("state");
  const codes = parsed.searchParams.getAll("code");
  if (states.length !== 1 || codes.length !== 1) {
    return undefined;
  }

  const state = states[0] ?? "";
  const code = codes[0] ?? "";
  if (!timingSafeStringEqual(state, pending.state)) {
    return undefined;
  }
  if (
    code.length < 1 ||
    code.length > MAX_CODE_LENGTH ||
    WHITESPACE_OR_CONTROL_RE.test(code)
  ) {
    return undefined;
  }

  return trimmed;
}

export function mapAntigravityUpstreamToAuth(
  upstreamId: string | undefined,
  apiKey: string,
): AntigravityManagedAuth | undefined {
  const normalized = upstreamId?.trim().toLowerCase() ?? "";
  if (normalized === "gemini") {
    return { method: "gemini-api-key", apiKey };
  }
  if (normalized === "vertex") {
    return { method: "agent-platform", apiKey };
  }
  return undefined;
}

export function antigravityManagedAuthPath(geminiHome: string): string {
  return path.join(path.resolve(geminiHome), ANTIGRAVITY_MANAGED_AUTH_FILENAME);
}

export async function readRawManagedAntigravityAuth(
  geminiHome: string,
): Promise<string | undefined> {
  try {
    return await fs.readFile(antigravityManagedAuthPath(geminiHome), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

export async function writeManagedAntigravityAuth(
  geminiHome: string,
  auth: AntigravityManagedAuth,
): Promise<void> {
  if (auth.apiKey) {
    registerKnownSecret(auth.apiKey);
  }
  const payload = auth.apiKey
    ? { method: auth.method, apiKey: auth.apiKey }
    : { method: auth.method };
  await atomicWriteFile0600(
    antigravityManagedAuthPath(geminiHome),
    `${JSON.stringify(payload, null, 2)}\n`,
  );
}

export async function restoreManagedAntigravityAuth(
  geminiHome: string,
  previousRaw: string | undefined,
): Promise<void> {
  const filePath = antigravityManagedAuthPath(geminiHome);
  if (previousRaw === undefined) {
    await fs.rm(filePath, { force: true }).catch(() => {});
  } else {
    await atomicWriteFile0600(filePath, previousRaw).catch(() => {});
  }
}

export async function removeManagedAntigravityAuth(geminiHome: string): Promise<void> {
  await fs.rm(antigravityManagedAuthPath(geminiHome), { force: true });
}
