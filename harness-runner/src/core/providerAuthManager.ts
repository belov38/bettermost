import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { ClientApp } from "@agentclientprotocol/sdk";

import type {
  AgentDriverKind,
  AgentProviderInstance,
  ProviderAuthErrorCode,
  ProviderAuthMethod,
  ProviderAuthState,
  RunnerProviderAuthProgressPayload,
  ServerProviderAuthCancelPayload,
  ServerProviderAuthStartPayload,
  ServerProviderAuthSubmitPayload,
} from "../protocol/types.js";
import { openAgyConnection, type AcpConnectionHandle } from "../drivers/antigravity/acpConnection.js";
import {
  ANTIGRAVITY_CALLBACK_REDIRECT_URI,
  agyLoginResponse,
  mapAntigravityUpstreamToAuth,
  parseAgyCodeAuthorizeUrl,
  readRawManagedAntigravityAuth,
  removeManagedAntigravityAuth,
  restoreManagedAntigravityAuth,
  writeManagedAntigravityAuth,
} from "../drivers/antigravity/auth.js";
import {
  antigravityAcpArgs,
  buildAntigravityChildEnv,
  readManagedAntigravityAuth,
} from "../drivers/antigravity/env.js";
import { CLAUDE_MANAGED_API_KEY_FILENAME } from "../drivers/claude/env.js";
import { resolveOpenCodeXdgDirs } from "../drivers/opencode/env.js";
import { OPENCODE_SUPPORTED_UPSTREAMS } from "../drivers/opencode/opencodeDriver.js";
import { redactSecrets, registerKnownSecret } from "./redact.js";
import {
  atomicWriteFile0600,
  captureCodexAuthSnapshot,
  clearCodexAuthOwnership,
  CODEX_OWNERSHIP_FILENAME,
  hashOpenCodeUpstreamEntry,
  isCodexAuthOwnedByBettermost,
  readManagedOpenCodeUpstreamHashes,
  recordCodexAuthOwnershipIfModified,
  resolveOpenCodeOwnershipPath,
  writeManagedOpenCodeUpstreamHashes,
  type CodexAuthFileSnapshot,
} from "./authOwnership.js";
import type { HarnessDriver } from "./driver.js";

const MAX_AUTH_TTL_SECONDS = 600; // 10 minutes hard cap
const DEFAULT_AUTH_TTL_SECONDS = 600;
const CALLBACK_DELIVERY_TIMEOUT_MS = 10_000;
const CLI_COMPLETION_AFTER_CALLBACK_TIMEOUT_MS = 15_000;
const CLI_ONESHOT_TIMEOUT_MS = 20_000;
const CLAUDE_API_VERIFY_TIMEOUT_MS = 10_000;
const ANTIGRAVITY_ACP_VERIFY_TIMEOUT_MS = 15_000;
const ANTIGRAVITY_ACP_LOGOUT_TIMEOUT_MS = 10_000;
const MAX_CLI_BUFFER_BYTES = 64 * 1024;

const ALLOWED_CODEX_AUTH_ORIGINS = new Set<string>(["https://auth.openai.com"]);
const ALLOWED_OPENCODE_UPSTREAM_IDS = new Set<string>(
  OPENCODE_SUPPORTED_UPSTREAMS.map((u) => u.id),
);

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;

export interface ParsedCallbackContract {
  readonly authorizeUrl: string;
  readonly expectedPort: number;
  readonly expectedPath: string;
  readonly expectedState: string;
  readonly callbackPrefix: string;
}

export interface ParsedDeviceCodeChallenge {
  readonly verificationUri: string;
  readonly userCode: string;
  readonly expiresInSeconds?: number;
}

export type CallbackValidationResult =
  | { readonly ok: true; readonly code: string; readonly state: string }
  | {
      readonly ok: false;
      readonly errorCode: "invalid_callback" | "state_mismatch" | "access_denied";
      readonly errorMessage: string;
      readonly abortAttempt?: boolean;
    };

export interface CallbackDeliveryParams {
  readonly port: number;
  readonly path: string;
  readonly code: string;
  readonly state: string;
  readonly timeoutMs: number;
}

export type ClaudeKeyVerifyResult =
  | { readonly ok: true; readonly status: "verified" | "saved_unverified" }
  | { readonly ok: false; readonly reason: string };

export interface ProviderAuthManagerOptions {
  readonly getDriver: (kind: AgentDriverKind) => HarnessDriver | undefined;
  readonly probeAndPublish: (
    drivers?: ReadonlyArray<AgentDriverKind>,
  ) => Promise<ReadonlyArray<AgentProviderInstance>>;
  readonly emitProgress: (payload: RunnerProviderAuthProgressPayload) => void;
  readonly spawnImpl?: (
    command: string,
    args: ReadonlyArray<string>,
    options: SpawnOptions,
  ) => ChildProcess;
  readonly deliverCallbackImpl?: (params: CallbackDeliveryParams) => Promise<number>;
  readonly verifyClaudeApiKeyImpl?: (
    apiKey: string,
    childEnv: NodeJS.ProcessEnv,
  ) => Promise<ClaudeKeyVerifyResult>;
  readonly oneshotTimeoutMs?: number;
  readonly nowImpl?: () => number;
  readonly log?: (
    level: "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

interface AntigravityCallbackContract {
  readonly authorizeUrl: string;
  readonly state: string;
  readonly callbackPrefix: string;
  readonly geminiHome: string;
}

interface ActiveAuthAttempt {
  readonly attemptId: string;
  readonly driverKind: AgentDriverKind;
  readonly instanceKey: string;
  readonly method: ProviderAuthMethod;
  readonly lockKey: string;
  readonly expiresAt: number;
  state: ProviderAuthState;
  terminal: boolean;
  submissionConsumed: boolean;
  child?: ChildProcess;
  childDetached?: boolean;
  abortController?: AbortController;
  releaseAuthGate?: () => void;
  expiryTimer?: ReturnType<typeof setTimeout>;
  callbackContract?: ParsedCallbackContract;
  antigravityAuthContract?: AntigravityCallbackContract;
  submittedSecrets?: string[];
  codexAuthBefore?: CodexAuthFileSnapshot;
  verificationUri?: string;
  userCode?: string;
  exitPromise?: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  inFlightOps: number;
}

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "");
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function isValidApiKeyInput(raw: string | undefined): raw is string {
  if (typeof raw !== "string") {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

async function readOptionalFile(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

async function restoreOptionalFile(filePath: string, previousContent: string | undefined): Promise<void> {
  if (previousContent === undefined) {
    await fs.rm(filePath, { force: true }).catch(() => {});
  } else {
    await atomicWriteFile0600(filePath, previousContent).catch(() => {});
  }
}

export function parseCodexDeviceCodeOutput(rawText: string): ParsedDeviceCodeChallenge | undefined {
  const clean = stripAnsi(rawText);
  const urlMatches = clean.match(/https:\/\/[^\s"'<>]+/g) ?? [];
  let verificationUri: string | undefined;
  for (const candidate of urlMatches) {
    const trimmed = candidate.replace(/[).,;]+$/, "");
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.hash &&
        ALLOWED_CODEX_AUTH_ORIGINS.has(parsed.origin)
      ) {
        verificationUri = parsed.toString();
        break;
      }
    } catch {
      // ignore invalid URL token
    }
  }
  if (!verificationUri) {
    return undefined;
  }

  const lines = clean.split(/\r?\n/);
  let userCode: string | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/.test(trimmed)) {
      userCode = trimmed;
      break;
    }
  }
  if (!userCode) {
    return undefined;
  }

  let expiresInSeconds: number | undefined;
  const expiryMatch = /expires\s+in\s+(\d+)\s+minute/i.exec(clean);
  if (expiryMatch?.[1]) {
    const mins = Number.parseInt(expiryMatch[1], 10);
    if (Number.isFinite(mins) && mins > 0) {
      expiresInSeconds = mins * 60;
    }
  }

  return {
    verificationUri,
    userCode,
    ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
  };
}

export function parseCodexCallbackOutput(rawText: string): ParsedCallbackContract | undefined {
  const clean = stripAnsi(rawText);
  const urlMatches = clean.match(/https:\/\/[^\s"'<>]+/g) ?? [];
  for (const candidate of urlMatches) {
    const trimmed = candidate.replace(/[).,;]+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      !ALLOWED_CODEX_AUTH_ORIGINS.has(parsed.origin)
    ) {
      continue;
    }
    const redirectValues = parsed.searchParams.getAll("redirect_uri");
    const stateValues = parsed.searchParams.getAll("state");
    const challengeValues = parsed.searchParams.getAll("code_challenge");
    const methodValues = parsed.searchParams.getAll("code_challenge_method");
    if (
      redirectValues.length !== 1 ||
      stateValues.length !== 1 ||
      challengeValues.length !== 1 ||
      methodValues.length !== 1
    ) {
      continue;
    }
    const redirectRaw = redirectValues[0];
    const state = stateValues[0];
    const codeChallenge = challengeValues[0];
    const codeChallengeMethod = methodValues[0];
    if (!redirectRaw || !state || !codeChallenge || codeChallengeMethod !== "S256") {
      continue;
    }

    let redirectUrl: URL;
    try {
      redirectUrl = new URL(redirectRaw);
    } catch {
      continue;
    }
    if (
      redirectUrl.protocol !== "http:" ||
      redirectUrl.username ||
      redirectUrl.password ||
      redirectUrl.hash
    ) {
      continue;
    }
    const host = redirectUrl.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost") {
      continue;
    }
    if (!redirectUrl.port) {
      continue;
    }
    const portNum = Number.parseInt(redirectUrl.port, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      continue;
    }
    if (!redirectUrl.pathname.startsWith("/")) {
      continue;
    }

    return {
      authorizeUrl: parsed.toString(),
      expectedPort: portNum,
      expectedPath: redirectUrl.pathname,
      expectedState: state,
      callbackPrefix: `http://127.0.0.1:${portNum}${redirectUrl.pathname}`,
    };
  }
  return undefined;
}

export function validatePastedCallbackUrl(
  rawCallbackUrl: string,
  contract: ParsedCallbackContract,
): CallbackValidationResult {
  const trimmed = rawCallbackUrl.trim();
  const invalidMsg = `Paste the complete return address from the sign-in tab. It should start with ${contract.callbackPrefix}.`;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, errorCode: "invalid_callback", errorMessage: invalidMsg };
  }

  if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.hash) {
    return { ok: false, errorCode: "invalid_callback", errorMessage: invalidMsg };
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost") {
    return { ok: false, errorCode: "invalid_callback", errorMessage: invalidMsg };
  }

  const portNum = parsed.port ? Number.parseInt(parsed.port, 10) : -1;
  if (portNum !== contract.expectedPort || parsed.pathname !== contract.expectedPath) {
    return { ok: false, errorCode: "invalid_callback", errorMessage: invalidMsg };
  }

  // Count query keys explicitly to reject duplicate code/state/error fields
  const codes: string[] = [];
  const states: string[] = [];
  const errors: string[] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (k === "code") {
      codes.push(v);
    } else if (k === "state") {
      states.push(v);
    } else if (k === "error") {
      errors.push(v);
    }
  }

  // Always require exactly one nonempty state matching this attempt BEFORE interpreting error or code.
  if (states.length !== 1 || !states[0]) {
    return { ok: false, errorCode: "invalid_callback", errorMessage: invalidMsg };
  }
  const state = states[0];
  if (!timingSafeStringEqual(state, contract.expectedState)) {
    return {
      ok: false,
      errorCode: "state_mismatch",
      errorMessage:
        "This address belongs to a different sign-in attempt. Copy the address from the latest tab, or start again.",
    };
  }

  // Must contain EITHER exactly one error OR exactly one code — never both, never duplicates.
  if (errors.length > 0) {
    if (errors.length !== 1 || codes.length > 0 || !errors[0]) {
      return { ok: false, errorCode: "invalid_callback", errorMessage: invalidMsg };
    }
    return {
      ok: false,
      errorCode: "access_denied",
      errorMessage: "Sign-in was declined.",
      abortAttempt: true,
    };
  }

  if (codes.length !== 1 || !codes[0]) {
    return { ok: false, errorCode: "invalid_callback", errorMessage: invalidMsg };
  }

  return { ok: true, code: codes[0], state };
}

function sendNumericLoopbackGet(
  port: number,
  requestPath: string,
  timeoutMs: number,
): Promise<{ readonly statusCode: number; readonly location?: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: "GET",
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const rawLoc = res.headers.location;
        const location = typeof rawLoc === "string" ? rawLoc : Array.isArray(rawLoc) ? rawLoc[0] : undefined;
        res.resume();
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            ...(location ? { location } : {}),
          }),
        );
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Loopback callback delivery timed out"));
    });
    req.on("error", (err) => reject(err));
    req.end();
  });
}

export function validateLocalSuccessRedirect(
  rawLocation: string,
  expectedPort: number,
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawLocation, `http://127.0.0.1:${expectedPort}`);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.hash) {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost") {
    return undefined;
  }
  const portNum = parsed.port ? Number.parseInt(parsed.port, 10) : -1;
  if (portNum !== expectedPort) {
    return undefined;
  }
  // Codex local login server redirects /auth/callback -> /success?... and waits for that GET before exiting.
  if (parsed.pathname !== "/success") {
    return undefined;
  }
  return `${parsed.pathname}${parsed.search}`;
}

export async function defaultDeliverLoopbackCallback(
  params: CallbackDeliveryParams,
): Promise<number> {
  const query = `code=${encodeURIComponent(params.code)}&state=${encodeURIComponent(params.state)}`;
  const first = await sendNumericLoopbackGet(
    params.port,
    `${params.path}?${query}`,
    params.timeoutMs,
  );
  if (first.statusCode >= 200 && first.statusCode < 300) {
    return first.statusCode;
  }
  if (first.statusCode >= 300 && first.statusCode < 400 && first.location) {
    const safeSuccessPath = validateLocalSuccessRedirect(first.location, params.port);
    if (!safeSuccessPath) {
      throw new Error("Rejected unexpected callback redirect destination");
    }
    const second = await sendNumericLoopbackGet(params.port, safeSuccessPath, params.timeoutMs);
    return second.statusCode;
  }
  return first.statusCode;
}

async function defaultVerifyClaudeApiKey(
  apiKey: string,
  childEnv: NodeJS.ProcessEnv,
): Promise<ClaudeKeyVerifyResult> {
  const rawBase = childEnv.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com";
  let modelsUrl: URL;
  try {
    const base = new URL(rawBase);
    if (base.protocol !== "https:" && base.protocol !== "http:") {
      return { ok: false, reason: "Invalid ANTHROPIC_BASE_URL configured in workspace." };
    }
    modelsUrl = new URL("/v1/models?limit=1", base);
  } catch {
    return { ok: false, reason: "Invalid ANTHROPIC_BASE_URL configured in workspace." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLAUDE_API_VERIFY_TIMEOUT_MS);
  timer.unref?.();
  try {
    const resp = await fetch(modelsUrl.toString(), {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, reason: "Anthropic rejected this API key. Check the key and try again." };
    }
    if (resp.ok) {
      return { ok: true, status: "verified" };
    }
    return {
      ok: false,
      reason: `Couldn’t verify the Anthropic API key (HTTP ${resp.status}). Try again.`,
    };
  } catch {
    return {
      ok: false,
      reason: "Couldn’t reach Anthropic to verify this API key. Check workspace network access and try again.",
    };
  } finally {
    clearTimeout(timer);
  }
}

interface StrictOpenCodeStore {
  readonly existed: boolean;
  readonly raw: string | undefined;
  readonly data: Record<string, unknown>;
}

async function readOpenCodeAuthStoreStrict(authPath: string): Promise<StrictOpenCodeStore> {
  let raw: string;
  try {
    raw = await fs.readFile(authPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { existed: false, raw: undefined, data: {} };
    }
    throw new Error("Couldn’t read the existing OpenCode credentials file.");
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("The existing OpenCode credentials file is empty or malformed.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("The existing OpenCode credentials file contains invalid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The existing OpenCode credentials file has an unexpected format.");
  }
  return {
    existed: true,
    raw,
    data: { ...(parsed as Record<string, unknown>) },
  };
}

function signalChildProcess(
  child: ChildProcess,
  signal: NodeJS.Signals,
  killGroup: boolean,
): void {
  if (killGroup && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // fall through to direct kill
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

function killChildQuietly(child: ChildProcess | undefined, killGroup = false): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  signalChildProcess(child, "SIGTERM", killGroup);
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      signalChildProcess(child, "SIGKILL", killGroup);
    }
  }, 1_500);
  timer.unref?.();
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    const reason = signal.reason;
    return Promise.reject(reason instanceof Error ? reason : new Error("Operation aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : new Error("Operation aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export class ProviderAuthManager {
  private readonly getDriver: ProviderAuthManagerOptions["getDriver"];
  private readonly probeAndPublish: ProviderAuthManagerOptions["probeAndPublish"];
  private readonly emitProgress: ProviderAuthManagerOptions["emitProgress"];
  private readonly spawnImpl: NonNullable<ProviderAuthManagerOptions["spawnImpl"]>;
  private readonly deliverCallbackImpl: NonNullable<
    ProviderAuthManagerOptions["deliverCallbackImpl"]
  >;
  private readonly verifyClaudeApiKeyImpl: NonNullable<
    ProviderAuthManagerOptions["verifyClaudeApiKeyImpl"]
  >;
  private readonly oneshotTimeoutMs: number;
  private readonly nowImpl: NonNullable<ProviderAuthManagerOptions["nowImpl"]>;
  private readonly log?: ProviderAuthManagerOptions["log"];

  private readonly attemptsById = new Map<string, ActiveAuthAttempt>();
  private readonly activeAttemptByLockKey = new Map<string, string>();
  private readonly completedOutcomeById = new Map<string, RunnerProviderAuthProgressPayload>();

  constructor(options: ProviderAuthManagerOptions) {
    this.getDriver = options.getDriver;
    this.probeAndPublish = options.probeAndPublish;
    this.emitProgress = options.emitProgress;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.deliverCallbackImpl = options.deliverCallbackImpl ?? defaultDeliverLoopbackCallback;
    this.verifyClaudeApiKeyImpl = options.verifyClaudeApiKeyImpl ?? defaultVerifyClaudeApiKey;
    this.oneshotTimeoutMs = Math.max(50, options.oneshotTimeoutMs ?? CLI_ONESHOT_TIMEOUT_MS);
    this.nowImpl = options.nowImpl ?? (() => Date.now());
    this.log = options.log;
  }

  hasActiveAttempt(driverKind: AgentDriverKind): boolean {
    for (const attempt of this.attemptsById.values()) {
      if (attempt.driverKind === driverKind && (!attempt.terminal || attempt.inFlightOps > 0)) {
        return true;
      }
    }
    return false;
  }

  private releaseLockIfIdle(attempt: ActiveAuthAttempt): void {
    if (!attempt.terminal || attempt.inFlightOps > 0) {
      return;
    }
    if (this.activeAttemptByLockKey.get(attempt.lockKey) === attempt.attemptId) {
      this.activeAttemptByLockKey.delete(attempt.lockKey);
    }
    if (attempt.releaseAuthGate) {
      const release = attempt.releaseAuthGate;
      attempt.releaseAuthGate = undefined;
      release();
    }
  }

  /**
   * Attaches a spawned child process to an attempt and retains the provider lock
   * via inFlightOps until the OS process actually exits (P1-5).
   */
  private attachTrackedChild(
    attempt: ActiveAuthAttempt,
    child: ChildProcess,
    opts?: { readonly detached?: boolean },
  ): boolean {
    const detached = Boolean(opts?.detached);
    if (attempt.terminal) {
      killChildQuietly(child, detached);
      return false;
    }
    attempt.child = child;
    attempt.childDetached = detached;
    attempt.inFlightOps++;
    let childReleased = false;
    const onChildDone = () => {
      if (childReleased) {
        return;
      }
      childReleased = true;
      if (attempt.child === child) {
        attempt.child = undefined;
        attempt.childDetached = undefined;
      }
      attempt.inFlightOps = Math.max(0, attempt.inFlightOps - 1);
      this.releaseLockIfIdle(attempt);
    };
    child.once("exit", onChildDone);
    child.once("close", onChildDone);
    child.once("error", onChildDone);
    return true;
  }

  async handleStart(payload: ServerProviderAuthStartPayload): Promise<void> {
    const lockKey = `${payload.driver_kind}:${payload.instance_key || "default"}`;
    const driver = this.getDriver(payload.driver_kind);
    const runtimeCfg = driver?.getAuthRuntimeConfig?.();
    if (!driver || !runtimeCfg) {
      this.emitProgress({
        attempt_id: payload.attempt_id,
        driver_kind: payload.driver_kind,
        instance_key: payload.instance_key || "default",
        method: payload.method,
        state: "failed",
        error_code: "unsupported",
        error_message: "This provider does not support interactive setup on this runner.",
      });
      return;
    }

    if (this.activeAttemptByLockKey.has(lockKey)) {
      this.emitProgress({
        attempt_id: payload.attempt_id,
        driver_kind: payload.driver_kind,
        instance_key: payload.instance_key || "default",
        method: payload.method,
        state: "failed",
        error_code: "busy",
        error_message: "A sign-in attempt is already in progress for this provider.",
      });
      return;
    }

    const ttlSec = Math.min(
      MAX_AUTH_TTL_SECONDS,
      Math.max(30, payload.ttl_seconds ?? DEFAULT_AUTH_TTL_SECONDS),
    );
    const expiresAt = this.nowImpl() + ttlSec * 1000;

    const attempt: ActiveAuthAttempt = {
      attemptId: payload.attempt_id,
      driverKind: payload.driver_kind,
      instanceKey: payload.instance_key || "default",
      method: payload.method,
      lockKey,
      expiresAt,
      state: "starting",
      terminal: false,
      submissionConsumed: false,
      inFlightOps: 1,
    };

    this.attemptsById.set(attempt.attemptId, attempt);
    this.activeAttemptByLockKey.set(lockKey, attempt.attemptId);

    attempt.expiryTimer = setTimeout(() => {
      this.expireAttempt(attempt);
    }, ttlSec * 1000);
    attempt.expiryTimer.unref?.();

    this.emitProgress({
      attempt_id: attempt.attemptId,
      driver_kind: attempt.driverKind,
      instance_key: attempt.instanceKey,
      method: attempt.method,
      state: "starting",
      expires_at: attempt.expiresAt,
    });

    try {
      if (attempt.driverKind === "codex") {
        switch (attempt.method) {
          case "device_code":
            await this.runCodexDeviceCode(attempt, driver, runtimeCfg);
            return;
          case "browser_callback":
            await this.runCodexBrowserCallback(attempt, driver, runtimeCfg);
            return;
          case "api_key":
            await this.runCodexApiKey(attempt, driver, runtimeCfg, payload.api_key);
            return;
          case "sign_out":
            await this.runCodexSignOut(attempt, driver, runtimeCfg);
            return;
          default:
            this.finishTerminal(attempt, "failed", {
              errorCode: "unsupported",
              errorMessage: "Unsupported sign-in method for Codex.",
            });
            return;
        }
      }

      if (attempt.driverKind === "claude") {
        switch (attempt.method) {
          case "api_key":
            await this.runClaudeApiKey(attempt, driver, runtimeCfg, payload.api_key);
            return;
          case "sign_out":
            await this.runClaudeSignOut(attempt, driver, runtimeCfg);
            return;
          default:
            this.finishTerminal(attempt, "failed", {
              errorCode: "unsupported",
              errorMessage: "Unsupported sign-in method for Claude.",
            });
            return;
        }
      }

      if (attempt.driverKind === "opencode") {
        if (runtimeCfg.externalServerUrl) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "unsupported",
            errorMessage:
              "This workspace uses an external OpenCode server. Configure credentials on that server.",
          });
          return;
        }
        switch (attempt.method) {
          case "upstream_api_key":
            await this.runOpenCodeUpstreamApiKey(
              attempt,
              driver,
              runtimeCfg,
              payload.upstream_id,
              payload.api_key,
            );
            return;
          case "sign_out":
            await this.runOpenCodeSignOut(attempt, driver, runtimeCfg, payload.upstream_id);
            return;
          default:
            this.finishTerminal(attempt, "failed", {
              errorCode: "unsupported",
              errorMessage: "Unsupported sign-in method for OpenCode.",
            });
            return;
        }
      }

      if (attempt.driverKind === "antigravity") {
        switch (attempt.method) {
          case "browser_callback":
            await this.runAntigravityBrowserCallback(attempt, driver, runtimeCfg);
            return;
          case "upstream_api_key":
            await this.runAntigravityUpstreamApiKey(
              attempt,
              driver,
              runtimeCfg,
              payload.upstream_id,
              payload.api_key,
            );
            return;
          case "sign_out":
            await this.runAntigravitySignOut(attempt, driver, runtimeCfg);
            return;
          default:
            this.finishTerminal(attempt, "failed", {
              errorCode: "unsupported",
              errorMessage: "Unsupported sign-in method for Antigravity.",
            });
            return;
        }
      }

      this.finishTerminal(attempt, "failed", {
        errorCode: "unsupported",
        errorMessage: "Unsupported provider.",
      });
    } catch (err) {
      this.log?.("warn", "Provider auth flow error", {
        driverKind: attempt.driverKind,
        method: attempt.method,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      this.finishTerminal(attempt, "failed", {
        errorCode: "internal",
        errorMessage: "Unable to complete sign-in. Try again.",
      });
    } finally {
      attempt.inFlightOps = Math.max(0, attempt.inFlightOps - 1);
      this.releaseLockIfIdle(attempt);
    }
  }

  async handleSubmit(payload: ServerProviderAuthSubmitPayload): Promise<void> {
    const completed = this.completedOutcomeById.get(payload.attempt_id);
    if (completed) {
      this.emitProgress(completed);
      return;
    }

    const attempt = this.attemptsById.get(payload.attempt_id);
    if (!attempt || attempt.terminal) {
      this.emitProgress({
        attempt_id: payload.attempt_id,
        driver_kind: attempt?.driverKind ?? "codex",
        instance_key: attempt?.instanceKey ?? "default",
        method: attempt?.method ?? "browser_callback",
        state: "expired",
        error_code: "session_ended",
        error_message: "This sign-in session has ended. Start again to get a new link.",
      });
      return;
    }

    if (attempt.driverKind === "antigravity") {
      await this.handleAntigravitySubmit(attempt, payload);
      return;
    }

    if (attempt.method !== "browser_callback" || !attempt.callbackContract) {
      this.emitProgress({
        attempt_id: attempt.attemptId,
        driver_kind: attempt.driverKind,
        instance_key: attempt.instanceKey,
        method: attempt.method,
        state: attempt.state,
        error_code: "invalid_callback",
        error_message: "This sign-in session is not waiting for a return address.",
      });
      return;
    }

    if (attempt.submissionConsumed) {
      this.emitProgress({
        attempt_id: attempt.attemptId,
        driver_kind: attempt.driverKind,
        instance_key: attempt.instanceKey,
        method: attempt.method,
        state: attempt.state,
        expires_at: attempt.expiresAt,
      });
      return;
    }

    const validation = validatePastedCallbackUrl(payload.callback_url, attempt.callbackContract);
    if (!validation.ok) {
      if (validation.abortAttempt) {
        this.finishTerminal(attempt, "failed", {
          errorCode: validation.errorCode,
          errorMessage: validation.errorMessage,
        });
        return;
      }
      this.emitProgress({
        attempt_id: attempt.attemptId,
        driver_kind: attempt.driverKind,
        instance_key: attempt.instanceKey,
        method: attempt.method,
        state: "awaiting_callback",
        authorize_url: attempt.callbackContract.authorizeUrl,
        callback_prefix: attempt.callbackContract.callbackPrefix,
        expires_at: attempt.expiresAt,
        error_code: validation.errorCode,
        error_message: validation.errorMessage,
      });
      return;
    }

    attempt.submissionConsumed = true;
    attempt.state = "verifying";
    attempt.inFlightOps++;
    this.emitProgress({
      attempt_id: attempt.attemptId,
      driver_kind: attempt.driverKind,
      instance_key: attempt.instanceKey,
      method: attempt.method,
      state: "verifying",
      expires_at: attempt.expiresAt,
    });

    try {
      const statusCode = await this.deliverCallbackImpl({
        port: attempt.callbackContract.expectedPort,
        path: attempt.callbackContract.expectedPath,
        code: validation.code,
        state: validation.state,
        timeoutMs: CALLBACK_DELIVERY_TIMEOUT_MS,
      });
      if (attempt.terminal) {
        return;
      }
      if (statusCode < 200 || statusCode >= 400) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "verification_failed",
          errorMessage: "Sign-in finished, but the workspace couldn’t verify the connection.",
        });
        return;
      }

      const exitPromise = attempt.exitPromise;
      if (exitPromise) {
        const exitRes = await Promise.race([
          exitPromise,
          new Promise<"timeout">((resolve) =>
            setTimeout(() => resolve("timeout"), CLI_COMPLETION_AFTER_CALLBACK_TIMEOUT_MS),
          ),
        ]);
        if (attempt.terminal) {
          return;
        }
        if (exitRes === "timeout" || exitRes.code !== 0) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "verification_failed",
            errorMessage: "Sign-in finished, but the workspace couldn’t verify the connection.",
          });
          return;
        }
      }

      const driver = this.getDriver(attempt.driverKind);
      const runtimeCfg = driver?.getAuthRuntimeConfig?.();
      if (driver && runtimeCfg) {
        await this.markCodexOwnershipIfModified(runtimeCfg, attempt.codexAuthBefore);
        if (attempt.terminal) {
          return;
        }
        const verified = await this.verifyAuthAfterChange(attempt, driver, true, "verified");
        if (!verified && !attempt.terminal) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "verification_failed",
            errorMessage: "Sign-in finished, but the workspace couldn’t verify the connection.",
          });
        }
      } else {
        this.finishTerminal(attempt, "failed", {
          errorCode: "internal",
          errorMessage: "Provider driver is unavailable.",
        });
      }
    } catch {
      if (attempt.terminal) {
        return;
      }
      this.finishTerminal(attempt, "expired", {
        errorCode: "session_ended",
        errorMessage: "This sign-in session has ended. Start again to get a new link.",
      });
    } finally {
      attempt.inFlightOps = Math.max(0, attempt.inFlightOps - 1);
      this.releaseLockIfIdle(attempt);
    }
  }

  handleCancel(payload: ServerProviderAuthCancelPayload): void {
    const attempt = this.attemptsById.get(payload.attempt_id);
    if (!attempt || attempt.terminal) {
      return;
    }
    this.finishTerminal(attempt, "canceled", {
      errorMessage: "Sign-in canceled.",
    });
  }

  abortAllOnDisconnect(): void {
    for (const attempt of [...this.attemptsById.values()]) {
      attempt.terminal = true;
      if (attempt.expiryTimer) {
        clearTimeout(attempt.expiryTimer);
        attempt.expiryTimer = undefined;
      }
      if (attempt.abortController && !attempt.abortController.signal.aborted) {
        attempt.abortController.abort(new Error("runner disconnected"));
      }
      attempt.abortController = undefined;
      killChildQuietly(attempt.child, Boolean(attempt.childDetached));
      attempt.child = undefined;
      attempt.childDetached = undefined;
      this.attemptsById.delete(attempt.attemptId);
      this.releaseLockIfIdle(attempt);
    }
    this.completedOutcomeById.clear();
  }

  shutdown(): void {
    this.abortAllOnDisconnect();
  }

  private expireAttempt(attempt: ActiveAuthAttempt): void {
    if (attempt.terminal) {
      return;
    }
    this.finishTerminal(attempt, "expired", {
      errorCode: "session_ended",
      errorMessage: "This sign-in session has ended. Start again to get a new link.",
    });
  }

  private finishTerminal(
    attempt: ActiveAuthAttempt,
    state: "succeeded" | "failed" | "canceled" | "expired",
    opts?: {
      readonly errorCode?: ProviderAuthErrorCode;
      readonly errorMessage?: string;
      readonly verificationStatus?: "verified" | "saved_unverified";
    },
  ): void {
    if (attempt.terminal) {
      return;
    }
    attempt.terminal = true;
    attempt.state = state;
    if (attempt.expiryTimer) {
      clearTimeout(attempt.expiryTimer);
      attempt.expiryTimer = undefined;
    }
    if (attempt.abortController && !attempt.abortController.signal.aborted) {
      attempt.abortController.abort(new Error(`auth attempt ${state}`));
    }
    attempt.abortController = undefined;
    killChildQuietly(attempt.child, Boolean(attempt.childDetached));
    attempt.child = undefined;
    attempt.childDetached = undefined;
    attempt.callbackContract = undefined;
    attempt.antigravityAuthContract = undefined;
    attempt.userCode = undefined;
    attempt.verificationUri = undefined;

    this.attemptsById.delete(attempt.attemptId);
    this.releaseLockIfIdle(attempt);

    const payload: RunnerProviderAuthProgressPayload = {
      attempt_id: attempt.attemptId,
      driver_kind: attempt.driverKind,
      instance_key: attempt.instanceKey,
      method: attempt.method,
      state,
      ...(opts?.verificationStatus ? { verification_status: opts.verificationStatus } : {}),
      ...(opts?.errorCode ? { error_code: opts.errorCode } : {}),
      ...(opts?.errorMessage ? { error_message: opts.errorMessage } : {}),
    };

    this.completedOutcomeById.set(attempt.attemptId, payload);
    const cleanupTimer = setTimeout(() => {
      this.completedOutcomeById.delete(attempt.attemptId);
    }, 60_000);
    cleanupTimer.unref?.();

    this.emitProgress(payload);
  }

  private resolveCodexHome(
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): string {
    return (
      cfg.codexHome?.trim() ||
      cfg.childEnv.CODEX_HOME?.trim() ||
      path.join(cfg.childEnv.HOME?.trim() || os.homedir(), ".codex")
    );
  }

  private async markCodexOwnershipIfModified(
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
    before?: CodexAuthFileSnapshot,
  ): Promise<void> {
    if (!before) {
      return;
    }
    try {
      await recordCodexAuthOwnershipIfModified(this.resolveCodexHome(cfg), before);
    } catch {
      // If Codex uses OS keyring rather than auth.json, skip marker gracefully
    }
  }

  private async verifyAuthAfterChange(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    expectAuthenticated: boolean,
    verificationStatus: "verified" | "saved_unverified" = "verified",
    expectedOpenCodeUpstreamId?: string,
  ): Promise<boolean> {
    if (attempt.terminal) {
      return false;
    }
    attempt.state = "verifying";
    this.emitProgress({
      attempt_id: attempt.attemptId,
      driver_kind: attempt.driverKind,
      instance_key: attempt.instanceKey,
      method: attempt.method,
      state: "verifying",
      expires_at: attempt.expiresAt,
    });

    await driver.refreshAfterAuthChange?.();
    if (attempt.terminal) {
      return false;
    }
    const inventory = await this.probeAndPublish([driver.driverKind]);
    if (attempt.terminal) {
      return false;
    }

    const updated = inventory.find((p) => p.driver_kind === driver.driverKind);
    if (expectAuthenticated) {
      let ok = false;
      if (updated && updated.status === "ready") {
        if (driver.driverKind === "opencode") {
          const prefix = expectedOpenCodeUpstreamId
            ? `${expectedOpenCodeUpstreamId.toLowerCase()}/`
            : undefined;
          ok =
            updated.auth_status === "authenticated" &&
            updated.models.length > 0 &&
            (!prefix || updated.models.some((m) => m.id.toLowerCase().startsWith(prefix)));
        } else {
          ok = updated.auth_status === "authenticated";
        }
      }
      if (!ok) {
        return false;
      }
    }

    this.finishTerminal(attempt, "succeeded", { verificationStatus });
    return true;
  }

  private async runCodexDeviceCode(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): Promise<void> {
    const codexHome = this.resolveCodexHome(cfg);
    await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
    attempt.codexAuthBefore = await captureCodexAuthSnapshot(codexHome);
    if (attempt.terminal) {
      return;
    }
    const env: NodeJS.ProcessEnv = {
      ...cfg.childEnv,
      NO_COLOR: "1",
      BROWSER: "/bin/true",
    };
    const child = this.spawnImpl(cfg.binaryPath, ["login", "--device-auth"], {
      cwd: cfg.workspaceRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!this.attachTrackedChild(attempt, child)) {
      return;
    }

    let buffer = "";
    let challengeEmitted = false;
    const onChunk = (chunk: Buffer | string) => {
      if (attempt.terminal || challengeEmitted) {
        return;
      }
      buffer = (buffer + chunk.toString()).slice(-MAX_CLI_BUFFER_BYTES);
      const parsed = parseCodexDeviceCodeOutput(buffer);
      if (parsed) {
        challengeEmitted = true;
        attempt.verificationUri = parsed.verificationUri;
        attempt.userCode = parsed.userCode;
        attempt.state = "awaiting_device_code";
        const effectiveExpiry = parsed.expiresInSeconds
          ? Math.min(attempt.expiresAt, this.nowImpl() + parsed.expiresInSeconds * 1000)
          : attempt.expiresAt;
        this.emitProgress({
          attempt_id: attempt.attemptId,
          driver_kind: attempt.driverKind,
          instance_key: attempt.instanceKey,
          method: attempt.method,
          state: "awaiting_device_code",
          verification_uri: parsed.verificationUri,
          user_code: parsed.userCode,
          expires_at: effectiveExpiry,
        });
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.once("error", () => {
      this.finishTerminal(attempt, "failed", {
        errorCode: "internal",
        errorMessage: "Unable to start Codex device sign-in.",
      });
    });

    child.once("exit", (code) => {
      if (attempt.terminal) {
        return;
      }
      if (code === 0) {
        attempt.inFlightOps++;
        void (async () => {
          try {
            await this.markCodexOwnershipIfModified(cfg, attempt.codexAuthBefore);
            if (attempt.terminal) {
              return;
            }
            const verified = await this.verifyAuthAfterChange(attempt, driver, true, "verified");
            if (!verified && !attempt.terminal) {
              this.finishTerminal(attempt, "failed", {
                errorCode: "verification_failed",
                errorMessage: "Sign-in finished, but the workspace couldn’t verify the connection.",
              });
            }
          } catch {
            this.finishTerminal(attempt, "failed", {
              errorCode: "verification_failed",
              errorMessage: "Sign-in finished, but the workspace couldn’t verify the connection.",
            });
          } finally {
            attempt.inFlightOps = Math.max(0, attempt.inFlightOps - 1);
            this.releaseLockIfIdle(attempt);
          }
        })();
      } else {
        this.finishTerminal(attempt, challengeEmitted ? "expired" : "failed", {
          errorCode: challengeEmitted ? "session_ended" : "internal",
          errorMessage: challengeEmitted
            ? "This sign-in session has ended. Start again to get a new link."
            : "Codex device sign-in failed to start.",
        });
      }
    });
  }

  private async runCodexBrowserCallback(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): Promise<void> {
    const codexHome = this.resolveCodexHome(cfg);
    await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
    attempt.codexAuthBefore = await captureCodexAuthSnapshot(codexHome);
    if (attempt.terminal) {
      return;
    }
    const env: NodeJS.ProcessEnv = {
      ...cfg.childEnv,
      NO_COLOR: "1",
      BROWSER: "/bin/true",
    };
    const child = this.spawnImpl(cfg.binaryPath, ["login"], {
      cwd: cfg.workspaceRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!this.attachTrackedChild(attempt, child)) {
      return;
    }

    let buffer = "";
    let contractEmitted = false;
    const onChunk = (chunk: Buffer | string) => {
      if (attempt.terminal || contractEmitted) {
        return;
      }
      buffer = (buffer + chunk.toString()).slice(-MAX_CLI_BUFFER_BYTES);
      const contract = parseCodexCallbackOutput(buffer);
      if (contract) {
        contractEmitted = true;
        attempt.callbackContract = contract;
        attempt.state = "awaiting_callback";
        this.emitProgress({
          attempt_id: attempt.attemptId,
          driver_kind: attempt.driverKind,
          instance_key: attempt.instanceKey,
          method: attempt.method,
          state: "awaiting_callback",
          authorize_url: contract.authorizeUrl,
          callback_prefix: contract.callbackPrefix,
          expires_at: attempt.expiresAt,
        });
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    attempt.exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    child.once("error", () => {
      this.finishTerminal(attempt, "failed", {
        errorCode: "internal",
        errorMessage: "Unable to start Codex browser sign-in.",
      });
    });

    child.once("exit", (code) => {
      if (attempt.terminal || attempt.submissionConsumed) {
        return;
      }
      if (code === 0) {
        attempt.inFlightOps++;
        void (async () => {
          try {
            await this.markCodexOwnershipIfModified(cfg, attempt.codexAuthBefore);
            if (attempt.terminal) {
              return;
            }
            const verified = await this.verifyAuthAfterChange(attempt, driver, true, "verified");
            if (!verified && !attempt.terminal) {
              this.finishTerminal(attempt, "failed", {
                errorCode: "verification_failed",
                errorMessage: "Sign-in finished, but the workspace couldn’t verify the connection.",
              });
            }
          } catch {
            this.finishTerminal(attempt, "failed", {
              errorCode: "verification_failed",
              errorMessage: "Sign-in finished, but the workspace couldn’t verify the connection.",
            });
          } finally {
            attempt.inFlightOps = Math.max(0, attempt.inFlightOps - 1);
            this.releaseLockIfIdle(attempt);
          }
        })();
        return;
      }
      this.finishTerminal(attempt, contractEmitted ? "expired" : "failed", {
        errorCode: contractEmitted ? "session_ended" : "internal",
        errorMessage: contractEmitted
          ? "This sign-in session has ended. Start again to get a new link."
          : "Codex browser sign-in failed to start.",
      });
    });
  }

  private async runCodexApiKey(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
    rawApiKey: string | undefined,
  ): Promise<void> {
    if (!isValidApiKeyInput(rawApiKey)) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "invalid_input",
        errorMessage: "Enter a valid API key.",
      });
      return;
    }
    const apiKey = rawApiKey.trim();
    const codexHome = path.resolve(this.resolveCodexHome(cfg));
    await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
    if (attempt.terminal) {
      return;
    }

    const authFilePath = path.join(codexHome, "auth.json");
    const markerFilePath = path.join(codexHome, CODEX_OWNERSHIP_FILENAME);
    const beforeSnapshot = await captureCodexAuthSnapshot(codexHome);
    const prevAuth = await readOptionalFile(authFilePath);
    const prevMarker = await readOptionalFile(markerFilePath);
    if (attempt.terminal) {
      return;
    }

    let touchedDisk = false;
    let committed = false;
    let spawnedChild: ChildProcess | undefined;
    let childTerminated: Promise<void> | undefined;

    try {
      const env: NodeJS.ProcessEnv = {
        ...cfg.childEnv,
        NO_COLOR: "1",
      };

      const child = this.spawnImpl(cfg.binaryPath, ["login", "--with-api-key"], {
        cwd: cfg.workspaceRoot,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (!this.attachTrackedChild(attempt, child)) {
        return;
      }
      spawnedChild = child;
      childTerminated = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const done = () => resolve();
        child.once("exit", done);
        child.once("close", done);
        // Only resolve on 'error' if spawn itself failed (no OS process created); never resolve early for a live PID.
        child.once("error", () => {
          if (child.pid === undefined) {
            resolve();
          }
        });
      });
      touchedDisk = true;

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          killChildQuietly(child);
          reject(new Error("codex login --with-api-key timed out"));
        }, this.oneshotTimeoutMs);
        timer.unref?.();

        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });

        child.stdin?.write(`${apiKey}\n`, "utf8", () => {
          child.stdin?.end();
        });
      });

      if (attempt.terminal) {
        return;
      }
      if (exitCode !== 0) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "verification_failed",
          errorMessage: "Codex rejected the API key.",
        });
        return;
      }

      await this.markCodexOwnershipIfModified(cfg, beforeSnapshot);
      if (attempt.terminal) {
        return;
      }

      // Codex CLI stores the API key locally and verifies it on the first model request.
      const verified = await this.verifyAuthAfterChange(attempt, driver, true, "saved_unverified");
      if (!verified) {
        if (!attempt.terminal) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "verification_failed",
            errorMessage: "Codex couldn’t load the saved API key.",
          });
        }
        return;
      }
      committed = true;
    } finally {
      if (touchedDisk && !committed) {
        // Always wait for the CLI process to actually exit BEFORE restoring auth.json so it cannot
        // write after rollback completes (Round-3 P1).
        if (spawnedChild) {
          killChildQuietly(spawnedChild);
        }
        if (childTerminated) {
          await childTerminated;
        }
        await restoreOptionalFile(authFilePath, prevAuth);
        await restoreOptionalFile(markerFilePath, prevMarker);
        await driver.refreshAfterAuthChange?.().catch(() => {});
        await this.probeAndPublish([driver.driverKind]).catch(() => {});
      }
    }
  }

  private async runCodexSignOut(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): Promise<void> {
    const codexHome = this.resolveCodexHome(cfg);
    const owned = await isCodexAuthOwnedByBettermost(codexHome);
    if (attempt.terminal) {
      return;
    }
    if (!owned) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "unsupported",
        errorMessage: "These Codex credentials are managed outside Bettermost and cannot be removed here.",
      });
      return;
    }

    const env: NodeJS.ProcessEnv = {
      ...cfg.childEnv,
      NO_COLOR: "1",
    };
    const child = this.spawnImpl(cfg.binaryPath, ["logout"], {
      cwd: cfg.workspaceRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!this.attachTrackedChild(attempt, child)) {
      return;
    }

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        killChildQuietly(child);
        reject(new Error("codex logout timed out"));
      }, CLI_ONESHOT_TIMEOUT_MS);
      timer.unref?.();

      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    if (attempt.terminal) {
      return;
    }
    if (exitCode !== 0) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "internal",
        errorMessage: "Unable to sign out of Codex.",
      });
      return;
    }

    await clearCodexAuthOwnership(codexHome);
    await this.verifyAuthAfterChange(attempt, driver, false, "verified");
  }

  private async runClaudeApiKey(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
    rawApiKey: string | undefined,
  ): Promise<void> {
    if (!isValidApiKeyInput(rawApiKey)) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "invalid_input",
        errorMessage: "Enter a valid Anthropic API key.",
      });
      return;
    }
    if (!cfg.claudeConfigDir) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "unsupported",
        errorMessage: "Claude credential directory is not configured on this runner.",
      });
      return;
    }

    const candidateKey = rawApiKey.trim();
    const keyPath = path.join(path.resolve(cfg.claudeConfigDir), CLAUDE_MANAGED_API_KEY_FILENAME);

    // Stage & verify the candidate key BEFORE modifying any existing credential on disk.
    attempt.state = "verifying";
    this.emitProgress({
      attempt_id: attempt.attemptId,
      driver_kind: attempt.driverKind,
      instance_key: attempt.instanceKey,
      method: attempt.method,
      state: "verifying",
      expires_at: attempt.expiresAt,
    });

    const check = await this.verifyClaudeApiKeyImpl(candidateKey, cfg.childEnv);
    if (attempt.terminal) {
      return;
    }
    if (!check.ok) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "verification_failed",
        errorMessage: check.reason,
      });
      return;
    }

    const prevKey = await readOptionalFile(keyPath);
    if (attempt.terminal) {
      return;
    }

    let wroteDisk = false;
    let committed = false;
    try {
      await atomicWriteFile0600(keyPath, `${candidateKey}\n`);
      wroteDisk = true;
      if (attempt.terminal) {
        return;
      }

      const verified = await this.verifyAuthAfterChange(attempt, driver, true, check.status);
      if (!verified) {
        if (!attempt.terminal) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "verification_failed",
            errorMessage: "Anthropic key verified, but Claude couldn’t initialize in this workspace.",
          });
        }
        return;
      }
      committed = true;
    } finally {
      if (wroteDisk && !committed) {
        await restoreOptionalFile(keyPath, prevKey);
        await this.probeAndPublish([driver.driverKind]).catch(() => {});
      }
    }
  }

  private async runClaudeSignOut(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): Promise<void> {
    if (!cfg.claudeConfigDir) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "unsupported",
        errorMessage: "Claude credential directory is not configured on this runner.",
      });
      return;
    }
    const keyPath = path.join(path.resolve(cfg.claudeConfigDir), CLAUDE_MANAGED_API_KEY_FILENAME);
    const existing = await readOptionalFile(keyPath);
    if (attempt.terminal) {
      return;
    }
    if (existing === undefined) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "unsupported",
        errorMessage: "These Claude credentials are managed outside Bettermost and cannot be removed here.",
      });
      return;
    }
    await fs.rm(keyPath, { force: true });
    await this.verifyAuthAfterChange(attempt, driver, false, "verified");
  }

  private resolveOpenCodeAuthPath(
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): string {
    if (cfg.opencodeHome) {
      return path.join(resolveOpenCodeXdgDirs(cfg.opencodeHome).data, "opencode", "auth.json");
    }
    const xdgData =
      cfg.childEnv.XDG_DATA_HOME?.trim() ||
      path.join(cfg.childEnv.HOME?.trim() || os.homedir(), ".local", "share");
    return path.join(path.resolve(xdgData), "opencode", "auth.json");
  }

  private async runOpenCodeUpstreamApiKey(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
    upstreamId: string | undefined,
    rawApiKey: string | undefined,
  ): Promise<void> {
    const normalizedUpstream = upstreamId?.trim().toLowerCase() ?? "";
    if (!ALLOWED_OPENCODE_UPSTREAM_IDS.has(normalizedUpstream)) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "invalid_input",
        errorMessage: "Choose a supported OpenCode upstream provider.",
      });
      return;
    }
    if (!isValidApiKeyInput(rawApiKey)) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "invalid_input",
        errorMessage: "Enter a valid API key.",
      });
      return;
    }

    const releaseAuthGate = driver.beginAuthExclusive
      ? driver.beginAuthExclusive()
      : driver.hasActiveTurns?.()
        ? undefined
        : () => {};
    if (!releaseAuthGate) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "busy",
        errorMessage: "Finish active OpenCode runs before changing OpenCode connections.",
      });
      return;
    }

    try {
      const authPath = this.resolveOpenCodeAuthPath(cfg);
      const markerPath = resolveOpenCodeOwnershipPath(authPath);
      let store: StrictOpenCodeStore;
      try {
        store = await readOpenCodeAuthStoreStrict(authPath);
      } catch (err) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "internal",
          errorMessage:
            err instanceof Error
              ? err.message
              : "Couldn’t read the existing OpenCode credentials file.",
        });
        return;
      }
      const prevMarkerRaw = await readOptionalFile(markerPath);
      const managedHashes = await readManagedOpenCodeUpstreamHashes(authPath);
      if (attempt.terminal) {
        return;
      }

      const nextData: Record<string, unknown> = { ...store.data };
      const newEntry = { type: "api", key: rawApiKey.trim() };
      nextData[normalizedUpstream] = newEntry;
      const nextManagedHashes: Record<string, string> = {
        ...managedHashes,
        [normalizedUpstream]: hashOpenCodeUpstreamEntry(newEntry),
      };

      let wroteDisk = false;
      let committed = false;
      try {
        await atomicWriteFile0600(authPath, `${JSON.stringify(nextData, null, 2)}\n`);
        wroteDisk = true;
        await writeManagedOpenCodeUpstreamHashes(authPath, nextManagedHashes);
        if (attempt.terminal) {
          return;
        }

        // Verify the SPECIFIC newly configured upstream contributes runnable models; rollback on any failure/cancel/exception.
        const verified = await this.verifyAuthAfterChange(
          attempt,
          driver,
          true,
          "verified",
          normalizedUpstream,
        );
        if (!verified) {
          if (!attempt.terminal) {
            this.finishTerminal(attempt, "failed", {
              errorCode: "verification_failed",
              errorMessage: `OpenCode couldn’t load models for ${normalizedUpstream}. Previous credentials were kept.`,
            });
          }
          return;
        }
        committed = true;
      } finally {
        if (wroteDisk && !committed) {
          await restoreOptionalFile(authPath, store.raw);
          await restoreOptionalFile(markerPath, prevMarkerRaw);
          await driver.refreshAfterAuthChange?.().catch(() => {});
          await this.probeAndPublish([driver.driverKind]).catch(() => {});
        }
      }
    } finally {
      releaseAuthGate();
    }
  }

  private async runOpenCodeSignOut(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
    upstreamId: string | undefined,
  ): Promise<void> {
    const releaseAuthGate = driver.beginAuthExclusive
      ? driver.beginAuthExclusive()
      : driver.hasActiveTurns?.()
        ? undefined
        : () => {};
    if (!releaseAuthGate) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "busy",
        errorMessage: "Finish active OpenCode runs before changing OpenCode connections.",
      });
      return;
    }
    try {
      const normalizedUpstream = upstreamId?.trim().toLowerCase() ?? "";
      if (!normalizedUpstream || !ALLOWED_OPENCODE_UPSTREAM_IDS.has(normalizedUpstream)) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "invalid_input",
          errorMessage: "Specify a connected OpenCode upstream to remove.",
        });
        return;
      }

      const authPath = this.resolveOpenCodeAuthPath(cfg);
      let store: StrictOpenCodeStore;
      try {
        store = await readOpenCodeAuthStoreStrict(authPath);
      } catch (err) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "internal",
          errorMessage:
            err instanceof Error
              ? err.message
              : "Couldn’t read the existing OpenCode credentials file.",
        });
        return;
      }
      const managedHashes = await readManagedOpenCodeUpstreamHashes(authPath);
      if (attempt.terminal) {
        return;
      }

      const currentEntry = store.data[normalizedUpstream];
      const expectedHash = managedHashes[normalizedUpstream];
      if (
        !store.existed ||
        currentEntry === undefined ||
        !expectedHash ||
        hashOpenCodeUpstreamEntry(currentEntry) !== expectedHash
      ) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "unsupported",
          errorMessage:
            "This OpenCode connection is managed outside Bettermost and cannot be removed here.",
        });
        return;
      }

      const nextData: Record<string, unknown> = { ...store.data };
      delete nextData[normalizedUpstream];
      const nextManagedHashes: Record<string, string> = { ...managedHashes };
      delete nextManagedHashes[normalizedUpstream];

      await atomicWriteFile0600(authPath, `${JSON.stringify(nextData, null, 2)}\n`);
      await writeManagedOpenCodeUpstreamHashes(authPath, nextManagedHashes);
      await this.verifyAuthAfterChange(attempt, driver, false, "verified");
    } finally {
      releaseAuthGate();
    }
  }

  private resolveAntigravityHome(
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): string | undefined {
    const raw = cfg.geminiHome?.trim() || cfg.childEnv.GEMINI_HOME?.trim();
    return raw ? path.resolve(raw) : undefined;
  }

  private async runAntigravityBrowserCallback(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): Promise<void> {
    const geminiHome = this.resolveAntigravityHome(cfg);
    if (!geminiHome) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "unsupported",
        errorMessage: "Antigravity credential directory is not configured on this runner.",
      });
      return;
    }

    const releaseAuthGate = driver.beginAuthExclusive
      ? driver.beginAuthExclusive()
      : driver.hasActiveTurns?.()
        ? undefined
        : () => {};
    if (!releaseAuthGate) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "busy",
        errorMessage: "Finish active Antigravity runs before changing Antigravity credentials.",
      });
      return;
    }
    attempt.releaseAuthGate = releaseAuthGate;

    await fs.mkdir(geminiHome, { recursive: true, mode: 0o700 });
    if (attempt.terminal) {
      return;
    }

    const env = buildAntigravityChildEnv({
      geminiHome,
      auth: { method: "oauth-personal" },
      sourceEnv: cfg.childEnv,
      extraAllowedEnv: Object.keys(cfg.childEnv),
    });
    const args = antigravityAcpArgs(geminiHome, { login: true });

    const child = this.spawnImpl(cfg.binaryPath, args, {
      cwd: cfg.workspaceRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    if (!this.attachTrackedChild(attempt, child, { detached: true })) {
      return;
    }
    child.stdin?.on("error", () => {});

    let lineBuffer = "";
    let contractEmitted = false;
    const processLine = (rawLine: string) => {
      if (attempt.terminal || contractEmitted) {
        return;
      }
      const cleanLine = stripAnsi(rawLine).replace(/\r$/, "");
      const parsed = parseAgyCodeAuthorizeUrl(cleanLine);
      if (parsed) {
        contractEmitted = true;
        attempt.antigravityAuthContract = {
          authorizeUrl: parsed.authorizeUrl,
          state: parsed.state,
          callbackPrefix: ANTIGRAVITY_CALLBACK_REDIRECT_URI,
          geminiHome,
        };
        attempt.state = "awaiting_callback";
        this.emitProgress({
          attempt_id: attempt.attemptId,
          driver_kind: attempt.driverKind,
          instance_key: attempt.instanceKey,
          method: attempt.method,
          state: "awaiting_callback",
          authorize_url: parsed.authorizeUrl,
          callback_prefix: ANTIGRAVITY_CALLBACK_REDIRECT_URI,
          expires_at: attempt.expiresAt,
        });
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (attempt.terminal || contractEmitted) {
        return;
      }
      lineBuffer += chunk.toString("utf8");
      let newlineIdx = lineBuffer.indexOf("\n");
      while (newlineIdx !== -1 && !contractEmitted && !attempt.terminal) {
        const line = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = lineBuffer.indexOf("\n");
      }
      if (lineBuffer.length > MAX_CLI_BUFFER_BYTES) {
        lineBuffer = lineBuffer.slice(-MAX_CLI_BUFFER_BYTES);
      }
    });
    child.stdout?.on("end", () => {
      if (!attempt.terminal && !contractEmitted && lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = redactSecrets(chunk.toString("utf8"), attempt.submittedSecrets).trim();
      if (text) {
        this.log?.("warn", "Antigravity login stderr", { output: text.slice(0, 512) });
      }
    });

    attempt.exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    child.once("error", () => {
      this.finishTerminal(attempt, "failed", {
        errorCode: "internal",
        errorMessage: "Unable to start Antigravity Google sign-in.",
      });
    });

    child.once("exit", () => {
      if (attempt.terminal || attempt.submissionConsumed) {
        return;
      }
      this.finishTerminal(attempt, contractEmitted ? "expired" : "failed", {
        errorCode: contractEmitted ? "session_ended" : "internal",
        errorMessage: contractEmitted
          ? "This sign-in session has ended. Start again to get a new link."
          : "Antigravity Google sign-in failed to start.",
      });
    });
  }

  private async handleAntigravitySubmit(
    attempt: ActiveAuthAttempt,
    payload: ServerProviderAuthSubmitPayload,
  ): Promise<void> {
    const contract = attempt.antigravityAuthContract;
    if (attempt.method !== "browser_callback" || !contract) {
      this.emitProgress({
        attempt_id: attempt.attemptId,
        driver_kind: attempt.driverKind,
        instance_key: attempt.instanceKey,
        method: attempt.method,
        state: attempt.state,
        error_code: "invalid_callback",
        error_message: "This sign-in session is not waiting for an authorization code.",
      });
      return;
    }

    if (attempt.submissionConsumed) {
      this.emitProgress({
        attempt_id: attempt.attemptId,
        driver_kind: attempt.driverKind,
        instance_key: attempt.instanceKey,
        method: attempt.method,
        state: attempt.state,
        expires_at: attempt.expiresAt,
      });
      return;
    }

    const validatedResponse = agyLoginResponse({ state: contract.state }, payload.callback_url);
    if (!validatedResponse) {
      this.emitProgress({
        attempt_id: attempt.attemptId,
        driver_kind: attempt.driverKind,
        instance_key: attempt.instanceKey,
        method: attempt.method,
        state: "awaiting_callback",
        authorize_url: contract.authorizeUrl,
        callback_prefix: contract.callbackPrefix,
        expires_at: attempt.expiresAt,
        error_code: "invalid_callback",
        error_message:
          "Paste the authorization code or the full return URL from the Antigravity page.",
      });
      return;
    }

    const child = attempt.child;
    if (!child || !child.stdin || child.exitCode !== null || child.signalCode !== null) {
      this.finishTerminal(attempt, "expired", {
        errorCode: "session_ended",
        errorMessage: "This sign-in session has ended. Start again to get a new link.",
      });
      return;
    }

    const submittedSecrets: string[] = [validatedResponse];
    if (validatedResponse.startsWith("https://")) {
      try {
        const parsed = new URL(validatedResponse);
        const extractedCode = parsed.searchParams.get("code");
        if (extractedCode) {
          submittedSecrets.push(extractedCode);
        }
      } catch {
        // already validated above
      }
    }
    attempt.submittedSecrets = submittedSecrets;

    attempt.submissionConsumed = true;
    attempt.state = "verifying";
    attempt.inFlightOps++;
    this.emitProgress({
      attempt_id: attempt.attemptId,
      driver_kind: attempt.driverKind,
      instance_key: attempt.instanceKey,
      method: attempt.method,
      state: "verifying",
      expires_at: attempt.expiresAt,
    });

    let prevManagedAuth: string | undefined;
    let wroteManagedAuth = false;
    let committed = false;
    let driverForRollback: HarnessDriver | undefined;

    try {
      child.stdin.write(`${validatedResponse}\n`, "utf8");

      const exitPromise = attempt.exitPromise;
      if (exitPromise) {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const exitRes = await Promise.race([
          exitPromise,
          new Promise<"timeout">((resolve) => {
            timeoutId = setTimeout(
              () => resolve("timeout"),
              CLI_COMPLETION_AFTER_CALLBACK_TIMEOUT_MS,
            );
            timeoutId.unref?.();
          }),
        ]);
        clearTimeout(timeoutId);
        if (attempt.terminal) {
          return;
        }
        if (exitRes === "timeout" || exitRes.code !== 0) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "verification_failed",
            errorMessage: "Antigravity couldn’t complete Google sign-in. Start again and retry.",
          });
          return;
        }
      }

      const driver = this.getDriver(attempt.driverKind);
      if (!driver) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "internal",
          errorMessage: "Provider driver is unavailable.",
        });
        return;
      }
      driverForRollback = driver;

      prevManagedAuth = await readRawManagedAntigravityAuth(contract.geminiHome);
      if (attempt.terminal) {
        return;
      }
      await writeManagedAntigravityAuth(contract.geminiHome, { method: "oauth-personal" });
      wroteManagedAuth = true;
      if (attempt.terminal) {
        return;
      }

      const verified = await this.verifyAuthAfterChange(attempt, driver, true, "verified");
      if (!verified) {
        let rollbackError: string | undefined;
        try {
          await restoreManagedAntigravityAuth(contract.geminiHome, prevManagedAuth);
        } catch (restoreErr) {
          rollbackError = redactSecrets(
            restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
            attempt.submittedSecrets,
          );
          this.log?.("error", "Failed to restore previous Antigravity credentials after verification failure", {
            error: rollbackError,
          });
        }
        wroteManagedAuth = false;
        await driverForRollback?.refreshAfterAuthChange?.().catch(() => {});
        await this.probeAndPublish([attempt.driverKind]).catch(() => {});
        if (!attempt.terminal) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "verification_failed",
            errorMessage: rollbackError
              ? "Sign-in finished, but the workspace couldn’t verify the connection and couldn’t restore the previous credentials."
              : "Sign-in finished, but the workspace couldn’t verify the connection.",
          });
        }
        return;
      }
      committed = true;
    } catch (err) {
      this.log?.("warn", "Antigravity browser sign-in submission failed", {
        error: redactSecrets(
          err instanceof Error ? err.message : String(err),
          attempt.submittedSecrets,
        ),
      });
      let rollbackError: string | undefined;
      if (wroteManagedAuth && !committed) {
        try {
          await restoreManagedAntigravityAuth(contract.geminiHome, prevManagedAuth);
        } catch (restoreErr) {
          rollbackError = redactSecrets(
            restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
            attempt.submittedSecrets,
          );
          this.log?.("error", "Failed to restore previous Antigravity credentials after submit error", {
            error: rollbackError,
          });
        }
        wroteManagedAuth = false;
        await driverForRollback?.refreshAfterAuthChange?.().catch(() => {});
        await this.probeAndPublish([attempt.driverKind]).catch(() => {});
      }
      if (!attempt.terminal) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "verification_failed",
          errorMessage: rollbackError
            ? "Sign-in finished, but the workspace couldn’t verify the connection and couldn’t restore the previous credentials."
            : "Sign-in finished, but the workspace couldn’t verify the connection.",
        });
      }
    } finally {
      try {
        if (wroteManagedAuth && !committed) {
          await restoreManagedAntigravityAuth(contract.geminiHome, prevManagedAuth).catch((restoreErr) => {
            this.log?.("error", "Failed to restore previous Antigravity credentials during cleanup", {
              error: redactSecrets(
                restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
                attempt.submittedSecrets,
              ),
            });
          });
          await driverForRollback?.refreshAfterAuthChange?.().catch(() => {});
          await this.probeAndPublish([attempt.driverKind]).catch(() => {});
        }
      } finally {
        attempt.inFlightOps = Math.max(0, attempt.inFlightOps - 1);
        this.releaseLockIfIdle(attempt);
      }
    }
  }

  private async runAntigravityUpstreamApiKey(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
    upstreamId: string | undefined,
    rawApiKey: string | undefined,
  ): Promise<void> {
    if (!isValidApiKeyInput(rawApiKey)) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "invalid_input",
        errorMessage: "Enter a valid API key.",
      });
      return;
    }
    const apiKey = rawApiKey.trim();
    registerKnownSecret(apiKey);

    const nextAuth = mapAntigravityUpstreamToAuth(upstreamId, apiKey);
    if (!nextAuth) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "invalid_input",
        errorMessage: "Choose a supported Antigravity API key provider (Gemini or Vertex AI).",
      });
      return;
    }

    const geminiHome = this.resolveAntigravityHome(cfg);
    if (!geminiHome) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "unsupported",
        errorMessage: "Antigravity credential directory is not configured on this runner.",
      });
      return;
    }

    const releaseAuthGate = driver.beginAuthExclusive
      ? driver.beginAuthExclusive()
      : driver.hasActiveTurns?.()
        ? undefined
        : () => {};
    if (!releaseAuthGate) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "busy",
        errorMessage: "Finish active Antigravity runs before changing Antigravity credentials.",
      });
      return;
    }

    const abortController = new AbortController();
    attempt.abortController = abortController;

    let prevManagedAuth: string | undefined;
    let wroteDisk = false;
    let committed = false;

    try {
      attempt.state = "verifying";
      this.emitProgress({
        attempt_id: attempt.attemptId,
        driver_kind: attempt.driverKind,
        instance_key: attempt.instanceKey,
        method: attempt.method,
        state: "verifying",
        expires_at: attempt.expiresAt,
      });

      prevManagedAuth = await readRawManagedAntigravityAuth(geminiHome);
      if (attempt.terminal) {
        return;
      }

      await writeManagedAntigravityAuth(geminiHome, nextAuth);
      wroteDisk = true;
      if (attempt.terminal) {
        return;
      }

      const verifyEnv = buildAntigravityChildEnv({
        geminiHome,
        auth: nextAuth,
        sourceEnv: cfg.childEnv,
        extraAllowedEnv: Object.keys(cfg.childEnv),
      });

      const verifyTimeoutMs = Math.min(this.oneshotTimeoutMs, ANTIGRAVITY_ACP_VERIFY_TIMEOUT_MS);
      const timeoutController = new AbortController();
      const timeoutId = setTimeout(
        () => timeoutController.abort(new Error("Antigravity API key verification timed out")),
        verifyTimeoutMs,
      );
      timeoutId.unref?.();
      const verifySignal = AbortSignal.any([abortController.signal, timeoutController.signal]);

      let rollbackFailed = false;
      const attemptRollback = async (): Promise<void> => {
        if (!wroteDisk || committed) return;
        wroteDisk = false;
        try {
          await restoreManagedAntigravityAuth(geminiHome, prevManagedAuth);
        } catch (restoreErr) {
          rollbackFailed = true;
          this.log?.("error", "Failed to restore previous Antigravity credentials after API key rejection", {
            error: redactSecrets(restoreErr instanceof Error ? restoreErr.message : String(restoreErr), [apiKey]),
          });
        }
        await driver.refreshAfterAuthChange?.().catch(() => {});
        await this.probeAndPublish([driver.driverKind]).catch(() => {});
      };

      let handle: AcpConnectionHandle | undefined;
      let verifyFailed = false;
      try {
        handle = await openAgyConnection({
          executable: cfg.binaryPath,
          geminiHome,
          cwd: cfg.workspaceRoot,
          env: verifyEnv,
          client: new ClientApp(),
          signal: verifySignal,
        });
        await raceWithAbort(
          handle.connection.agent.request("session/new", {
            cwd: cfg.workspaceRoot,
            mcpServers: [],
          }),
          verifySignal,
        );
      } catch (err) {
        verifyFailed = true;
        const redactedErr = redactSecrets(err instanceof Error ? err.message : String(err), [apiKey]);
        this.log?.("warn", "Antigravity API key verification failed", {
          upstreamId: upstreamId?.trim().toLowerCase(),
          error: redactedErr,
        });
      } finally {
        clearTimeout(timeoutId);
        await handle?.close().catch(() => {});
      }

      if (verifyFailed) {
        await attemptRollback();
        if (!attempt.terminal) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "verification_failed",
            errorMessage: rollbackFailed
              ? "Antigravity rejected this API key, and the previous credential could not be restored. Re-enter a valid credential."
              : "Antigravity rejected this API key. Check the key and try again.",
          });
        }
        return;
      }

      if (attempt.terminal) {
        return;
      }

      let verified = false;
      try {
        verified = await this.verifyAuthAfterChange(attempt, driver, true, "verified");
      } catch (verifyErr) {
        this.log?.("warn", "Antigravity post-save probe threw an error", {
          error: redactSecrets(verifyErr instanceof Error ? verifyErr.message : String(verifyErr), [apiKey]),
        });
        verified = false;
      }
      if (!verified) {
        await attemptRollback();
        if (!attempt.terminal) {
          this.finishTerminal(attempt, "failed", {
            errorCode: "verification_failed",
            errorMessage: rollbackFailed
              ? "Antigravity couldn’t verify the saved API key, and the previous credential could not be restored. Re-enter a valid credential."
              : "Antigravity couldn’t verify the saved API key.",
          });
        }
        return;
      }
      committed = true;
    } finally {
      try {
        if (attempt.abortController === abortController) {
          attempt.abortController = undefined;
        }
        if (wroteDisk && !committed) {
          try {
            await restoreManagedAntigravityAuth(geminiHome, prevManagedAuth);
          } catch (restoreErr) {
            this.log?.("error", "Failed to restore previous Antigravity credentials during cleanup", {
              error: redactSecrets(restoreErr instanceof Error ? restoreErr.message : String(restoreErr), [apiKey]),
            });
          }
          await driver.refreshAfterAuthChange?.().catch(() => {});
          await this.probeAndPublish([driver.driverKind]).catch(() => {});
        }
      } finally {
        releaseAuthGate();
      }
    }
  }

  private async runAntigravitySignOut(
    attempt: ActiveAuthAttempt,
    driver: HarnessDriver,
    cfg: ReturnType<NonNullable<HarnessDriver["getAuthRuntimeConfig"]>>,
  ): Promise<void> {
    const geminiHome = this.resolveAntigravityHome(cfg);
    if (!geminiHome) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "unsupported",
        errorMessage: "Antigravity credential directory is not configured on this runner.",
      });
      return;
    }

    const releaseAuthGate = driver.beginAuthExclusive
      ? driver.beginAuthExclusive()
      : driver.hasActiveTurns?.()
        ? undefined
        : () => {};
    if (!releaseAuthGate) {
      this.finishTerminal(attempt, "failed", {
        errorCode: "busy",
        errorMessage: "Finish active Antigravity runs before changing Antigravity credentials.",
      });
      return;
    }

    const abortController = new AbortController();
    attempt.abortController = abortController;

    try {
      const currentAuth = readManagedAntigravityAuth(geminiHome);
      if (!currentAuth) {
        this.finishTerminal(attempt, "failed", {
          errorCode: "unsupported",
          errorMessage:
            "These Antigravity credentials are managed outside Bettermost and cannot be removed here.",
        });
        return;
      }
      if (currentAuth.apiKey) {
        registerKnownSecret(currentAuth.apiKey);
      }

      if (cfg.binaryPath?.trim()) {
        const logoutEnv = buildAntigravityChildEnv({
          geminiHome,
          ...(currentAuth ? { auth: currentAuth } : {}),
          sourceEnv: cfg.childEnv,
          extraAllowedEnv: Object.keys(cfg.childEnv),
        });
        const timeoutController = new AbortController();
        const timeoutId = setTimeout(
          () => timeoutController.abort(new Error("Antigravity ACP logout timed out")),
          Math.min(this.oneshotTimeoutMs, ANTIGRAVITY_ACP_LOGOUT_TIMEOUT_MS),
        );
        timeoutId.unref?.();
        const logoutSignal = AbortSignal.any([abortController.signal, timeoutController.signal]);

        let handle: AcpConnectionHandle | undefined;
        try {
          handle = await openAgyConnection({
            executable: cfg.binaryPath,
            geminiHome,
            cwd: cfg.workspaceRoot,
            env: logoutEnv,
            client: new ClientApp(),
            signal: logoutSignal,
          });
          if (handle.initialize.agentCapabilities?.auth?.logout) {
            await raceWithAbort(handle.connection.agent.request("logout", {}), logoutSignal);
          }
        } catch (err) {
          this.log?.("warn", "Antigravity ACP logout skipped or failed; removing managed credentials", {
            error: redactSecrets(
              err instanceof Error ? err.message : String(err),
              currentAuth?.apiKey ? [currentAuth.apiKey] : undefined,
            ),
          });
        } finally {
          clearTimeout(timeoutId);
          await handle?.close().catch(() => {});
        }
      }

      if (attempt.terminal) {
        return;
      }

      const isApiKeyManaged =
        currentAuth?.method === "gemini-api-key" || currentAuth?.method === "agent-platform";

      // For managed API keys, deleting .bettermost-auth.json is what clears the credential.
      // For Google OAuth (oauth-personal), keep ownership metadata until sign-out is confirmed
      // so a failed logout leaves auth_source="managed_store" and the user can retry Sign out.
      if (isApiKeyManaged) {
        await removeManagedAntigravityAuth(geminiHome);
        if (attempt.terminal) {
          return;
        }
      }

      attempt.state = "verifying";
      this.emitProgress({
        attempt_id: attempt.attemptId,
        driver_kind: attempt.driverKind,
        instance_key: attempt.instanceKey,
        method: attempt.method,
        state: "verifying",
        expires_at: attempt.expiresAt,
      });

      await driver.refreshAfterAuthChange?.();
      if (attempt.terminal) {
        return;
      }
      const inventory = await this.probeAndPublish([driver.driverKind]);
      if (attempt.terminal) {
        return;
      }

      const updated = inventory.find((p) => p.driver_kind === driver.driverKind);
      if (updated?.auth_status !== "unauthenticated") {
        this.finishTerminal(attempt, "failed", {
          errorCode: "internal",
          errorMessage:
            updated?.auth_status === "authenticated"
              ? "Unable to sign out of Antigravity."
              : "Unable to confirm Antigravity sign-out. Check workspace connectivity and try again.",
        });
        return;
      }

      if (!isApiKeyManaged && currentAuth) {
        await removeManagedAntigravityAuth(geminiHome);
      }

      this.finishTerminal(attempt, "succeeded", { verificationStatus: "verified" });
    } finally {
      if (attempt.abortController === abortController) {
        attempt.abortController = undefined;
      }
      releaseAuthGate();
    }
  }
}
