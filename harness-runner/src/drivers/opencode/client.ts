import type { TurnMcpConfig } from "../../core/mcp.js";
import { redactSecrets } from "../../core/redact.js";
import type {
  AgentInteractionMode,
  AgentProviderModel,
  AgentRuntimeMode,
} from "../../protocol/types.js";

import type {
  OpenCodeCompactionConfig,
  OpenCodeModelLimit,
} from "./opencodePreparedCompaction.js";

export type OpenCodeApiVersion = "v1" | "v2";

export class OpenCodeHttpError extends Error {
  readonly status: number;
  readonly operation: string;
  readonly body: string;

  constructor(operation: string, status: number, body: string) {
    super(`OpenCode ${operation} failed with HTTP ${status}: ${redactSecrets(body.slice(0, 400))}`);
    this.name = "OpenCodeHttpError";
    this.status = status;
    this.operation = operation;
    this.body = body;
  }
}

export class OpenCodeSessionNotFoundError extends OpenCodeHttpError {
  readonly sessionId: string;

  constructor(sessionId: string, body = "Session not found") {
    super(`getSession(${sessionId})`, 404, body);
    this.name = "OpenCodeSessionNotFoundError";
    this.sessionId = sessionId;
  }
}

export interface OpenCodeServerConfig {
  readonly compaction?: OpenCodeCompactionConfig;
  readonly autoShareEnabled: boolean;
}

export interface OpenCodeHealthResponse {
  readonly healthy: boolean;
  readonly version?: string;
  readonly apiVersion?: OpenCodeApiVersion;
}

export interface OpenCodeSession {
  readonly id: string;
  readonly directory?: string;
}

export interface OpenCodePromptReceipt {
  readonly inboxId?: string;
}

export interface OpenCodeShellOutput {
  readonly output: string;
  readonly cursor: number;
  readonly size: number;
}

export interface OpenCodeShellInfo {
  readonly id: string;
  readonly status: "running" | "exited" | "killed" | string;
  readonly exit?: number;
  readonly command?: string;
}

export interface OpenCodePromptBody {
  readonly parts: ReadonlyArray<Record<string, unknown>>;
  readonly model?: {
    readonly providerID: string;
    readonly modelID: string;
  };
  readonly agent?: string;
  readonly system?: string;
}

export interface OpenCodeSseEvent {
  readonly type: string;
  readonly properties: Record<string, unknown>;
  readonly directory?: string;
}

export interface OpenCodeSseSubscription {
  readonly ready: Promise<{ readonly isGlobal: boolean }>;
  readonly done: Promise<void>;
  readonly close: () => void;
  readonly internalSignal?: AbortSignal;
}

export interface OpenCodeClientOptions {
  readonly baseUrl: string;
  readonly password?: string;
  readonly apiVersion?: OpenCodeApiVersion;
  readonly requestTimeoutMs?: number;
  readonly sseConnectTimeoutMs?: number;
  readonly reconnectDelayMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_DELAY_MS = 250;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isJsonContentType(contentType: string | null): boolean {
  return Boolean(contentType && contentType.toLowerCase().includes("application/json"));
}

function makeBasicAuthHeader(password: string | undefined): string | undefined {
  if (!password) {
    return undefined;
  }
  return `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
}

/**
 * Node fetch rejects non-ASCII ByteString header values.
 * Encode Unicode directory paths with encodeURIComponent, matching OpenCode SDK behavior.
 */
export function encodeDirectoryHeader(cwd: string): string {
  return /[^\x00-\x7f]/.test(cwd) ? encodeURIComponent(cwd) : cwd;
}

export function buildV1PermissionRules(
  runtimeMode: AgentRuntimeMode,
): Array<Record<string, unknown>> {
  if (runtimeMode === "full-access") {
    return [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "external_directory", pattern: "*", action: "allow" },
    ];
  }
  const editAction = runtimeMode === "auto-accept-edits" ? "allow" : "ask";
  return [
    { permission: "*", pattern: "*", action: "ask" },
    { permission: "read", pattern: "*", action: "allow" },
    { permission: "read", pattern: "*.env", action: "ask" },
    { permission: "read", pattern: "*.env.*", action: "ask" },
    { permission: "glob", pattern: "*", action: "allow" },
    { permission: "grep", pattern: "*", action: "allow" },
    { permission: "lsp", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "*", action: "ask" },
    { permission: "edit", pattern: "*", action: editAction },
    { permission: "question", pattern: "*", action: "allow" },
  ];
}

export function buildV2PermissionRules(
  runtimeMode: AgentRuntimeMode,
  interactionMode: AgentInteractionMode,
): Array<{ readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }> {
  const rules: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }> =
    runtimeMode === "full-access"
      ? [{ action: "*", resource: "*", effect: "allow" }]
      : [
          { action: "*", resource: "*", effect: "ask" },
          { action: "read", resource: "*", effect: "allow" },
          // Last-match-wins: protect .env / .env.* files after wildcard read:* (#3)
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "**/.env", effect: "ask" },
          { action: "read", resource: "**/.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "read", resource: "**/.env.example", effect: "allow" },
          { action: "glob", resource: "*", effect: "allow" },
          { action: "grep", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "ask" },
          { action: "edit", resource: "*", effect: runtimeMode === "auto-accept-edits" ? "allow" : "ask" },
          { action: "external_directory", resource: "*", effect: "ask" },
        ];
  if (interactionMode === "plan") {
    rules.push({ action: "edit", resource: "*", effect: "deny" });
  }
  return rules;
}

function matchesV1PermissionRules(
  actual: unknown,
  expected: ReadonlyArray<Record<string, unknown>>,
): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    return false;
  }
  return expected.every((exp, i) => {
    const act = actual[i];
    return (
      isRecord(act) &&
      act.permission === exp.permission &&
      act.pattern === exp.pattern &&
      act.action === exp.action
    );
  });
}

function matchesV2PermissionRules(
  actual: unknown,
  expected: ReadonlyArray<{ readonly action: string; readonly resource: string; readonly effect: string }>,
): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    return false;
  }
  return expected.every((exp, i) => {
    const act = actual[i];
    return (
      isRecord(act) &&
      act.action === exp.action &&
      act.resource === exp.resource &&
      act.effect === exp.effect
    );
  });
}

function extractSseDirectory(raw: Record<string, unknown>, inner?: Record<string, unknown>): string | undefined {
  const direct = asString(raw.directory);
  if (direct) return direct;
  if (isRecord(raw.location)) {
    const locDir = asString(raw.location.directory);
    if (locDir) return locDir;
  }
  if (inner) {
    const innerDir = asString(inner.directory);
    if (innerDir) return innerDir;
    if (isRecord(inner.location)) {
      const innerLocDir = asString(inner.location.directory);
      if (innerLocDir) return innerLocDir;
    }
  }
  return undefined;
}

function normalizeSsePayload(raw: unknown): OpenCodeSseEvent | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  // /global/event wraps events in { directory, payload: { type, properties } }
  if (isRecord(raw.payload) && typeof raw.payload.type === "string") {
    const directory = extractSseDirectory(raw, raw.payload);
    return {
      type: raw.payload.type,
      properties: isRecord(raw.payload.properties)
        ? raw.payload.properties
        : isRecord(raw.payload.data)
          ? raw.payload.data
          : {},
      ...(directory ? { directory } : {}),
    };
  }
  if (typeof raw.type === "string") {
    const directory = extractSseDirectory(raw);
    return {
      type: raw.type,
      properties: isRecord(raw.properties)
        ? raw.properties
        : isRecord(raw.data)
          ? raw.data
          : {},
      ...(directory ? { directory } : {}),
    };
  }
  return undefined;
}

function parseV1ProviderModels(raw: unknown): AgentProviderModel[] {
  if (!isRecord(raw)) {
    return [];
  }

  const allProviders = Array.isArray(raw.all)
    ? raw.all
    : Array.isArray(raw.providers)
      ? raw.providers
      : [];

  // Respect an explicitly empty `connected: []` array — never list unconnected providers (#19)
  const rawConnected = Array.isArray(raw.connected) ? raw.connected : undefined;
  const connectedSet = new Set<string>(
    rawConnected ? rawConnected.filter((v): v is string => typeof v === "string") : [],
  );
  if (rawConnected !== undefined && connectedSet.size === 0) {
    return [];
  }

  const defaults = isRecord(raw.default) ? raw.default : {};
  const models: AgentProviderModel[] = [];
  let assignedDefault = false;

  for (const prov of allProviders) {
    if (!isRecord(prov)) continue;
    const providerId = asString(prov.id);
    if (!providerId) continue;
    if (rawConnected !== undefined && !connectedSet.has(providerId)) continue;

    const providerName = asString(prov.name) ?? providerId;
    const defaultModelForProvider = asString(defaults[providerId]);
    const rawModels = isRecord(prov.models) ? prov.models : {};

    for (const [modelKey, modelVal] of Object.entries(rawModels)) {
      if (!isRecord(modelVal)) continue;
      const modelId = asString(modelVal.id) ?? modelKey;
      const fullId = `${providerId}/${modelId}`;
      const modelName = asString(modelVal.name) ?? modelId;
      const limit = isRecord(modelVal.limit) ? modelVal.limit : undefined;
      const contextWindow =
        typeof limit?.input === "number" && Number.isFinite(limit.input) && limit.input > 0
          ? limit.input
          : typeof limit?.context === "number" && Number.isFinite(limit.context) && limit.context > 0
            ? limit.context
            : undefined;
      const supportsReasoning = modelVal.reasoning === true;
      const isDefault = !assignedDefault && defaultModelForProvider === modelId;
      if (isDefault) {
        assignedDefault = true;
      }

      models.push({
        id: fullId,
        display_name: `${providerName}: ${modelName}`,
        ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
        ...(supportsReasoning ? { supports_reasoning: true } : {}),
        ...(isDefault ? { is_default: true } : {}),
      });
    }
  }

  return models;
}

function parseV1ProviderModelLimits(raw: unknown): Map<string, OpenCodeModelLimit> {
  const limits = new Map<string, OpenCodeModelLimit>();
  if (!isRecord(raw)) {
    return limits;
  }
  const allProviders = Array.isArray(raw.all)
    ? raw.all
    : Array.isArray(raw.providers)
      ? raw.providers
      : [];
  for (const prov of allProviders) {
    if (!isRecord(prov)) continue;
    const providerId = asString(prov.id);
    if (!providerId) continue;
    const rawModels = isRecord(prov.models) ? prov.models : {};
    for (const [modelKey, modelVal] of Object.entries(rawModels)) {
      if (!isRecord(modelVal)) continue;
      const modelId = asString(modelVal.id) ?? modelKey;
      const limit = isRecord(modelVal.limit) ? modelVal.limit : undefined;
      if (!limit || typeof limit.context !== "number" || limit.context <= 0) continue;
      limits.set(`${providerId}/${modelId}`, {
        context: limit.context,
        ...(typeof limit.input === "number" && limit.input > 0 ? { input: limit.input } : {}),
        ...(typeof limit.output === "number" && limit.output > 0 ? { output: limit.output } : {}),
      });
    }
  }
  return limits;
}

const V2_DEFAULT_MODEL_TIMEOUT_MS = 1_000;

function v2ModelFullId(item: Record<string, unknown>): string | undefined {
  const providerId = asString(item.providerID);
  // OpenCode v2 indexes configured model aliases by `id` (which may differ from upstream `modelID`) (#9)
  const selectableId = asString(item.id) ?? asString(item.modelID);
  if (!selectableId) return undefined;
  return providerId && !selectableId.startsWith(`${providerId}/`)
    ? `${providerId}/${selectableId}`
    : selectableId;
}

/**
 * Marks the model OpenCode would start a session with. Without its answer, OpenCode falls back to the
 * first listed (newest) model, which is also what clients pick when nothing is marked.
 */
function markV2DefaultModel(
  models: AgentProviderModel[],
  defaultModelId: string | undefined,
): AgentProviderModel[] {
  if (!defaultModelId || !models.some((model) => model.id === defaultModelId)) {
    return models;
  }
  return models.map((model) => (model.id === defaultModelId ? { ...model, is_default: true } : model));
}

function parseV2Models(raw: unknown): AgentProviderModel[] {
  if (!isRecord(raw) || !Array.isArray(raw.data)) {
    return [];
  }
  const models: AgentProviderModel[] = [];
  for (const item of raw.data) {
    if (!isRecord(item)) continue;
    if (item.enabled === false) continue;
    const fullId = v2ModelFullId(item);
    if (!fullId) continue;
    const displayName = asString(item.name) ?? fullId;
    const limit = isRecord(item.limit) ? item.limit : undefined;
    const contextWindow =
      typeof limit?.input === "number" && Number.isFinite(limit.input) && limit.input > 0
        ? limit.input
        : typeof limit?.context === "number" && Number.isFinite(limit.context) && limit.context > 0
          ? limit.context
          : undefined;
    const caps = isRecord(item.capabilities) ? item.capabilities : undefined;
    const supportsReasoning = caps?.reasoning === true;
    const rawVariants = Array.isArray(item.variants) ? item.variants : [];
    const supportedEfforts = rawVariants
      .map((variant) => (isRecord(variant) ? asString(variant.id) : asString(variant)))
      .filter((id): id is string => id !== undefined);

    models.push({
      id: fullId,
      display_name: displayName,
      ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
      ...(supportsReasoning ? { supports_reasoning: true } : {}),
      ...(supportedEfforts.length > 0 ? { supported_efforts: supportedEfforts } : {}),
    });
  }
  return models;
}

export class OpenCodeClient {
  readonly baseUrl: string;
  private apiVersion: OpenCodeApiVersion;
  private readonly authHeader?: string;
  private readonly requestTimeoutMs: number;
  private readonly sseConnectTimeoutMs: number;
  private readonly reconnectDelayMs: number;

  constructor(options: OpenCodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiVersion = options.apiVersion ?? "v1";
    this.authHeader = makeBasicAuthHeader(options.password);
    this.requestTimeoutMs = Math.max(100, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.sseConnectTimeoutMs = Math.max(
      200,
      options.sseConnectTimeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS,
    );
    this.reconnectDelayMs = Math.max(50, options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS);
  }

  getApiVersion(): OpenCodeApiVersion {
    return this.apiVersion;
  }

  /**
   * Detects whether the target server is OpenCode v2 (`/api/info` JSON) or v1 (`/global/health` JSON).
   * Strictly verifies JSON Content-Type so HTML 200 web-UI fallbacks are never mistaken for readiness (#3).
   */
  async detectHealth(signal?: AbortSignal): Promise<OpenCodeHealthResponse> {
    // 1. Probe OpenCode v2: GET /api/info
    try {
      const v2Res = await this.fetchWithTimeout("detectHealth(/api/info)", "GET", "/api/info", {
        ...(signal ? { signal } : {}),
      });
      if (v2Res.status === 401) {
        throw new OpenCodeHttpError("detectHealth(/api/info)", 401, v2Res.text);
      }
      if (v2Res.ok && isJsonContentType(v2Res.contentType)) {
        const parsed = JSON.parse(v2Res.text) as unknown;
        if (isRecord(parsed) && asString(parsed.version)) {
          this.apiVersion = "v2";
          return {
            healthy: true,
            version: asString(parsed.version)!,
            apiVersion: "v2",
          };
        }
      }
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 401) {
        throw err;
      }
      // Fall through to v1 check
    }

    // 2. Probe OpenCode v1: GET /global/health
    const v1Res = await this.fetchWithTimeout(
      "detectHealth(/global/health)",
      "GET",
      "/global/health",
      { ...(signal ? { signal } : {}) },
    );
    if (v1Res.status === 401) {
      throw new OpenCodeHttpError("detectHealth(/global/health)", 401, v1Res.text);
    }
    if (!v1Res.ok) {
      throw new OpenCodeHttpError("detectHealth(/global/health)", v1Res.status, v1Res.text);
    }
    if (!isJsonContentType(v1Res.contentType)) {
      return { healthy: false };
    }
    const parsed = JSON.parse(v1Res.text) as unknown;
    if (!isRecord(parsed)) {
      return { healthy: false };
    }
    if (parsed.healthy === true) {
      this.apiVersion = "v1";
      return {
        healthy: true,
        ...(asString(parsed.version) ? { version: asString(parsed.version) } : {}),
        apiVersion: "v1",
      };
    }
    return { healthy: false };
  }

  async health(signal?: AbortSignal): Promise<OpenCodeHealthResponse> {
    return this.detectHealth(signal);
  }

  async listModels(cwd?: string, signal?: AbortSignal): Promise<AgentProviderModel[]> {
    if (this.apiVersion === "v2") {
      const route = cwd
        ? `/api/model?location%5Bdirectory%5D=${encodeURIComponent(cwd)}`
        : "/api/model";
      const [data, defaultModel] = await Promise.all([
        this.requestJson("listModels(/api/model)", "GET", route, {
          ...(signal ? { signal } : {}),
        }),
        this.readV2DefaultModel(cwd, signal),
      ]);
      return markV2DefaultModel(parseV2Models(data), defaultModel);
    }

    try {
      const data = await this.requestJson("listProviders", "GET", "/provider", {
        ...(cwd ? { cwd } : {}),
        ...(signal ? { signal } : {}),
      });
      return parseV1ProviderModels(data);
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 404) {
        const data = await this.requestJson("listConfigProviders", "GET", "/config/providers", {
          ...(cwd ? { cwd } : {}),
          ...(signal ? { signal } : {}),
        });
        return parseV1ProviderModels(data);
      }
      throw err;
    }
  }

  /**
   * OpenCode 2's own pick for a new session (its configured default, else its fallback). Optional and
   * bounded to one second so it can never stall the model list (adapted from T3 Code #60284).
   */
  private async readV2DefaultModel(
    cwd: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    const route = cwd
      ? `/api/model/default?location%5Bdirectory%5D=${encodeURIComponent(cwd)}`
      : "/api/model/default";
    const timeout = AbortSignal.timeout(V2_DEFAULT_MODEL_TIMEOUT_MS);
    try {
      const raw = await this.requestJson("readDefaultModel(/api/model/default)", "GET", route, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const data = isRecord(raw) && isRecord(raw.data) ? raw.data : undefined;
      return data ? v2ModelFullId(data) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Best-effort read of OpenCode v2 workspace usage limits (`GET /api/experimental/usage/limits`).
   * Returns `{ kind: "unsupported" }` on OpenCode v1 or servers without the experimental endpoint.
   */
  async readUsageLimits(
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: "ok"; readonly body: unknown }
    | { readonly kind: "unsupported" }
    | { readonly kind: "failed"; readonly message?: string }
  > {
    if (this.apiVersion !== "v2") {
      return { kind: "unsupported" };
    }
    const route = cwd
      ? `/api/experimental/usage/limits?${new URLSearchParams({ "location[directory]": cwd }).toString()}`
      : "/api/experimental/usage/limits";
    try {
      const res = await this.fetchWithTimeout("readUsageLimits", "GET", route, {
        ...(signal ? { signal } : {}),
      });
      if (
        res.status === 403 ||
        res.status === 404 ||
        res.status === 405 ||
        (res.ok && !isJsonContentType(res.contentType))
      ) {
        return { kind: "unsupported" };
      }
      if (!res.ok) {
        let message: string | undefined;
        if (isJsonContentType(res.contentType)) {
          try {
            const errBody = JSON.parse(res.text) as unknown;
            if (isRecord(errBody) && typeof errBody.message === "string" && errBody.message.trim()) {
              message = redactSecrets(errBody.message.trim());
            }
          } catch {
            // ignore non-JSON error body
          }
        }
        message ??= `OpenCode usage request failed (HTTP ${res.status}).${
          res.status === 401 ? " Check the OpenCode API key." : ""
        }`;
        return { kind: "failed", message };
      }
      try {
        const parsed = JSON.parse(res.text) as unknown;
        return { kind: "ok", body: parsed };
      } catch {
        return { kind: "failed", message: "Could not read the OpenCode usage response." };
      }
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
      return {
        kind: "failed",
        message: isTimeout
          ? "The OpenCode usage check timed out."
          : "Could not reach OpenCode to read usage.",
      };
    }
  }

  async listModelLimits(cwd?: string, signal?: AbortSignal): Promise<Map<string, OpenCodeModelLimit>> {
    if (this.apiVersion === "v2") {
      return new Map();
    }
    try {
      const data = await this.requestJson("listProviders", "GET", "/provider", {
        ...(cwd ? { cwd } : {}),
        ...(signal ? { signal } : {}),
      });
      return parseV1ProviderModelLimits(data);
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 404) {
        const data = await this.requestJson("listConfigProviders", "GET", "/config/providers", {
          ...(cwd ? { cwd } : {}),
          ...(signal ? { signal } : {}),
        });
        return parseV1ProviderModelLimits(data);
      }
      throw err;
    }
  }

  async getServerConfig(
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeServerConfig> {
    if (this.apiVersion === "v2") {
      return { autoShareEnabled: false };
    }
    const raw = await this.requestJson("getConfig", "GET", "/config", {
      ...(cwd ? { cwd } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!isRecord(raw)) {
      return { autoShareEnabled: false };
    }
    const compaction: OpenCodeCompactionConfig | undefined = isRecord(raw.compaction)
      ? {
          ...(typeof raw.compaction.auto === "boolean" ? { auto: raw.compaction.auto } : {}),
          ...(typeof raw.compaction.reserved === "number" &&
          Number.isFinite(raw.compaction.reserved)
            ? { reserved: raw.compaction.reserved }
            : {}),
        }
      : undefined;
    const autoShareEnabled =
      raw.share === "auto" ||
      raw.autoshare === true ||
      (isRecord(raw.share) && raw.share.auto === true);
    return {
      ...(compaction ? { compaction } : {}),
      autoShareEnabled,
    };
  }

  async getCompactionConfig(
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeCompactionConfig | undefined> {
    const config = await this.getServerConfig(cwd, signal);
    return config.compaction;
  }

  async getSessionFull(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const route =
      this.apiVersion === "v2"
        ? `/api/session/${encodeURIComponent(sessionId)}`
        : `/session/${encodeURIComponent(sessionId)}`;
    try {
      const raw = await this.requestJson(
        `getSessionFull(${sessionId})`,
        "GET",
        route,
        this.apiVersion === "v2"
          ? { ...(signal ? { signal } : {}) }
          : { cwd, ...(signal ? { signal } : {}) },
      );
      const data = isRecord(raw) && isRecord(raw.data) ? raw.data : raw;
      if (!isRecord(data) || !asString(data.id)) {
        throw new Error(`OpenCode getSessionFull(${sessionId}) response missing id`);
      }
      return data;
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 404) {
        throw new OpenCodeSessionNotFoundError(sessionId, err.body);
      }
      throw err;
    }
  }

  async listSessionChildren(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    if (this.apiVersion === "v2") {
      return [];
    }
    const raw = await this.requestJson(
      `listSessionChildren(${sessionId})`,
      "GET",
      `/session/${encodeURIComponent(sessionId)}/children`,
      { cwd, ...(signal ? { signal } : {}) },
    );
    return Array.isArray(raw) ? raw.filter(isRecord) : [];
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    options?: { readonly messageID?: string; readonly signal?: AbortSignal },
  ): Promise<OpenCodeSession> {
    if (this.apiVersion === "v2") {
      throw new Error("OpenCode v2 does not support v1 session.fork");
    }
    const body: Record<string, unknown> = {};
    if (options?.messageID) {
      body.messageID = options.messageID;
    }
    const data = await this.requestJson(
      `forkSession(${sessionId})`,
      "POST",
      `/session/${encodeURIComponent(sessionId)}/fork`,
      {
        cwd,
        body,
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
    if (!isRecord(data) || !asString(data.id)) {
      throw new Error(`OpenCode forkSession(${sessionId}) response missing id`);
    }
    return {
      id: asString(data.id)!,
      ...(asString(data.directory) ? { directory: asString(data.directory) } : {}),
    };
  }

  async summarizeSession(
    sessionId: string,
    cwd: string,
    body: {
      readonly providerID: string;
      readonly modelID: string;
      readonly auto?: boolean;
    },
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<void> {
    if (this.apiVersion === "v2") {
      throw new Error("OpenCode v2 does not support v1 session.summarize");
    }
    await this.requestText(
      `summarizeSession(${sessionId})`,
      "POST",
      `/session/${encodeURIComponent(sessionId)}/summarize`,
      {
        cwd,
        body,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
  }

  async promptSync(
    sessionId: string,
    cwd: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.apiVersion === "v2") {
      throw new Error("OpenCode v2 does not support v1 promptSync noReply");
    }
    const raw = await this.requestJson(
      `promptSync(${sessionId})`,
      "POST",
      `/session/${encodeURIComponent(sessionId)}/message`,
      {
        cwd,
        body,
        ...(signal ? { signal } : {}),
      },
    );
    return isRecord(raw) ? raw : {};
  }

  async deleteSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<void> {
    const route =
      this.apiVersion === "v2"
        ? `/api/session/${encodeURIComponent(sessionId)}`
        : `/session/${encodeURIComponent(sessionId)}`;
    await this.requestText(
      `deleteSession(${sessionId})`,
      "DELETE",
      route,
      this.apiVersion === "v2"
        ? { ...(signal ? { signal } : {}) }
        : { cwd, ...(signal ? { signal } : {}) },
    );
  }
  async createSession(
    cwd: string,
    options?: {
      readonly title?: string;
      readonly runtimeMode?: AgentRuntimeMode;
      readonly interactionMode?: AgentInteractionMode;
      readonly agent?: string;
      readonly model?: { readonly providerID: string; readonly modelID: string };
    },
  ): Promise<OpenCodeSession> {
    const runtimeMode = options?.runtimeMode ?? "full-access";
    const interactionMode = options?.interactionMode ?? "default";

    if (this.apiVersion === "v2") {
      const body: Record<string, unknown> = {
        location: { directory: cwd },
        permissions: buildV2PermissionRules(runtimeMode, interactionMode),
      };
      if (options?.title) body.title = options.title;
      if (options?.agent) body.agent = options.agent;
      if (options?.model) {
        body.model = { providerID: options.model.providerID, id: options.model.modelID };
      }

      const raw = await this.requestJson("createSession(v2)", "POST", "/api/session", { body });
      const data = isRecord(raw) && isRecord(raw.data) ? raw.data : raw;
      if (!isRecord(data) || !asString(data.id)) {
        throw new Error("OpenCode v2 createSession response missing data.id");
      }
      return {
        id: asString(data.id)!,
        directory: cwd,
      };
    }

    const body: Record<string, unknown> = {
      permission: buildV1PermissionRules(runtimeMode),
    };
    if (options?.title) body.title = options.title;

    const data = await this.requestJson("createSession(v1)", "POST", "/session", {
      cwd,
      body,
    });
    if (!isRecord(data) || !asString(data.id)) {
      throw new Error("OpenCode createSession response missing id");
    }
    return {
      id: asString(data.id)!,
      ...(asString(data.directory) ? { directory: asString(data.directory) } : {}),
    };
  }

  async getSession(sessionId: string, cwd: string): Promise<OpenCodeSession> {
    const route =
      this.apiVersion === "v2"
        ? `/api/session/${encodeURIComponent(sessionId)}`
        : `/session/${encodeURIComponent(sessionId)}`;
    try {
      const raw = await this.requestJson(
        `getSession(${sessionId})`,
        "GET",
        route,
        this.apiVersion === "v2" ? {} : { cwd },
      );
      const data = isRecord(raw) && isRecord(raw.data) ? raw.data : raw;
      if (!isRecord(data) || !asString(data.id)) {
        throw new Error(`OpenCode getSession(${sessionId}) response missing id`);
      }
      return {
        id: asString(data.id)!,
        ...(asString(data.directory) ? { directory: asString(data.directory) } : {}),
      };
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 404) {
        throw new OpenCodeSessionNotFoundError(sessionId, err.body);
      }
      throw err;
    }
  }

  /**
   * Updates native session permissions on every resumed turn and verifies the server actually
   * applied them (fail-closed if server ignores `permission` on 200 or rejects) (#1).
   */
  async updateSessionPermissions(
    sessionId: string,
    cwd: string,
    runtimeMode: AgentRuntimeMode,
    interactionMode: AgentInteractionMode,
  ): Promise<void> {
    if (this.apiVersion === "v2") {
      const expectedRules = buildV2PermissionRules(runtimeMode, interactionMode);
      await this.requestText(
        `updateSessionPermissions(${sessionId})`,
        "PATCH",
        `/api/session/${encodeURIComponent(sessionId)}`,
        {
          body: { permissions: expectedRules },
        },
      );
      const rawSession = await this.requestJson(
        `verifySessionPermissions(${sessionId})`,
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}`,
        {},
      );
      const sessionData =
        isRecord(rawSession) && isRecord(rawSession.data) ? rawSession.data : rawSession;
      if (!isRecord(sessionData) || !matchesV2PermissionRules(sessionData.permissions, expectedRules)) {
        throw new Error(
          `OpenCode v2 server did not apply requested permissions for session "${sessionId}" (fail-closed)`,
        );
      }
      return;
    }

    const expectedRules = buildV1PermissionRules(runtimeMode);
    const patchText = await this.requestText(
      `updateSessionPermissions(${sessionId})`,
      "PATCH",
      `/session/${encodeURIComponent(sessionId)}`,
      {
        cwd,
        body: { permission: expectedRules },
      },
    );

    let sessionObj: unknown;
    if (patchText.trim()) {
      try {
        sessionObj = JSON.parse(patchText);
      } catch {
        sessionObj = undefined;
      }
    }
    if (!isRecord(sessionObj)) {
      sessionObj = await this.requestJson(
        `verifySessionPermissions(${sessionId})`,
        "GET",
        `/session/${encodeURIComponent(sessionId)}`,
        { cwd },
      );
    }
    if (!isRecord(sessionObj) || !matchesV1PermissionRules(sessionObj.permission, expectedRules)) {
      throw new Error(
        `OpenCode v1 server did not apply requested permissions for session "${sessionId}" (fail-closed)`,
      );
    }
  }

  async switchAgent(sessionId: string, agent: string): Promise<void> {
    if (this.apiVersion !== "v2") return;
    await this.requestText(
      `switchAgent(${sessionId})`,
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/agent`,
      { body: { agent } },
    );
  }

  async switchModel(
    sessionId: string,
    model: { readonly providerID: string; readonly modelID: string },
  ): Promise<void> {
    if (this.apiVersion !== "v2") return;
    await this.requestText(
      `switchModel(${sessionId})`,
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/model`,
      { body: { model: { providerID: model.providerID, id: model.modelID } } },
    );
  }

  async promptAsync(
    sessionId: string,
    cwd: string,
    body: OpenCodePromptBody,
    options?: { readonly signal?: AbortSignal; readonly delivery?: "steer" | "queue" },
  ): Promise<OpenCodePromptReceipt> {
    if (this.apiVersion === "v2") {
      const text = body.parts
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => String(p.text))
        .join("\n");
      const rawText = await this.requestText(
        `prompt(${sessionId})`,
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/prompt`,
        {
          body: {
            text,
            ...(options?.delivery ? { delivery: options.delivery } : {}),
          },
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      );
      if (rawText.trim()) {
        try {
          const parsed: unknown = JSON.parse(rawText);
          const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : parsed;
          const inboxId = isRecord(data) ? asString(data.id) : undefined;
          if (inboxId) {
            return { inboxId };
          }
        } catch {
          // Non-JSON or empty body; ignore
        }
      }
      return {};
    }

    await this.requestText(
      `promptAsync(${sessionId})`,
      "POST",
      `/session/${encodeURIComponent(sessionId)}/prompt_async`,
      {
        cwd,
        body,
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
    return {};
  }

  async getShell(
    shellId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeShellInfo | undefined> {
    if (this.apiVersion !== "v2") {
      return undefined;
    }
    const route = `/api/shell/${encodeURIComponent(shellId)}?location%5Bdirectory%5D=${encodeURIComponent(cwd)}`;
    const raw = await this.requestJson(`getShell(${shellId})`, "GET", route, {
      ...(signal ? { signal } : {}),
    });
    const data = isRecord(raw) && isRecord(raw.data) ? raw.data : raw;
    if (!isRecord(data)) {
      return undefined;
    }
    const id = asString(data.id) ?? shellId;
    const status = asString(data.status) ?? "running";
    const exit = typeof data.exit === "number" ? data.exit : undefined;
    const command = asString(data.command);
    return {
      id,
      status,
      ...(exit !== undefined ? { exit } : {}),
      ...(command ? { command } : {}),
    };
  }

  async getShellOutput(
    shellId: string,
    cwd: string,
    cursor = 0,
    limit = 65_536,
    signal?: AbortSignal,
  ): Promise<OpenCodeShellOutput | undefined> {
    if (this.apiVersion !== "v2") {
      return undefined;
    }
    const params = new URLSearchParams();
    params.set("location[directory]", cwd);
    params.set("cursor", String(Math.max(0, Math.floor(cursor))));
    params.set("limit", String(Math.max(1, Math.floor(limit))));
    const route = `/api/shell/${encodeURIComponent(shellId)}/output?${params.toString()}`;
    const raw = await this.requestJson(`getShellOutput(${shellId})`, "GET", route, {
      ...(signal ? { signal } : {}),
    });
    const data = isRecord(raw) && isRecord(raw.data) ? raw.data : raw;
    if (!isRecord(data)) {
      return undefined;
    }
    const output = typeof data.output === "string" ? data.output : "";
    const nextCursor = typeof data.cursor === "number" && Number.isFinite(data.cursor) ? data.cursor : cursor;
    const size = typeof data.size === "number" && Number.isFinite(data.size) ? data.size : nextCursor;
    return { output, cursor: nextCursor, size };
  }

  async registerMcpServer(
    cwd: string,
    mcp: TurnMcpConfig,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const route = this.apiVersion === "v2" ? "/api/mcp" : "/mcp";
    const body = {
      name: mcp.serverName,
      config: {
        type: "remote",
        url: mcp.url,
        headers: {
          Authorization: `Bearer ${mcp.bearerToken}`,
        },
        enabled: true,
      },
    };
    try {
      await this.requestText(`registerMcpServer(${mcp.serverName})`, "POST", route, {
        ...(this.apiVersion === "v2" ? {} : { cwd }),
        body,
        ...(signal ? { signal } : {}),
      });
      return true;
    } catch (err) {
      if (
        err instanceof OpenCodeHttpError &&
        (err.status === 404 || err.status === 405 || err.status === 501)
      ) {
        return false;
      }
      throw err;
    }
  }

  async disconnectMcpServer(
    cwd: string,
    serverName: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const encoded = encodeURIComponent(serverName);
    const route =
      this.apiVersion === "v2"
        ? `/api/mcp/${encoded}/disconnect`
        : `/mcp/${encoded}/disconnect`;
    try {
      await this.requestText(`disconnectMcpServer(${serverName})`, "POST", route, {
        ...(this.apiVersion === "v2" ? {} : { cwd }),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (
        err instanceof OpenCodeHttpError &&
        (err.status === 404 || err.status === 405 || err.status === 501)
      ) {
        return;
      }
      throw err;
    }
  }

  async abortSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<void> {
    if (this.apiVersion === "v2") {
      await this.requestText(
        `interruptSession(${sessionId})`,
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/interrupt`,
        { ...(signal ? { signal } : {}) },
      );
      return;
    }

    await this.requestText(
      `abortSession(${sessionId})`,
      "POST",
      `/session/${encodeURIComponent(sessionId)}/abort`,
      { cwd, ...(signal ? { signal } : {}) },
    );
  }

  /**
   * Moves foreground shell commands and eligible Code Mode scripts in an OpenCode 2
   * session to the background so an accepted steer can be read without waiting.
   */
  async backgroundSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (this.apiVersion !== "v2") {
      return;
    }
    await this.requestText(
      `backgroundSession(${sessionId})`,
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/background`,
      { ...(signal ? { signal } : {}) },
    );
  }

  async replyPermission(
    sessionId: string,
    requestId: string,
    cwd: string,
    reply: "once" | "always" | "reject",
    message?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.apiVersion === "v2") {
      await this.requestText(
        `replyPermissionV2(${requestId})`,
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
        {
          body: {
            decision: reply,
            ...(message ? { message } : {}),
          },
          ...(signal ? { signal } : {}),
        },
      );
      return;
    }

    try {
      await this.requestText(
        `replyPermission(${requestId})`,
        "POST",
        `/permission/${encodeURIComponent(requestId)}/reply`,
        {
          cwd,
          body: {
            reply,
            ...(message ? { message } : {}),
          },
          ...(signal ? { signal } : {}),
        },
      );
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 404) {
        // Fallback to OpenCode v1 permission endpoint
        await this.requestText(
          `replyPermissionV1(${requestId})`,
          "POST",
          `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
          {
            cwd,
            body: {
              response: reply,
              ...(message ? { message } : {}),
            },
            ...(signal ? { signal } : {}),
          },
        );
        return;
      }
      throw err;
    }
  }

  async replyQuestion(
    requestId: string,
    cwd: string,
    answers: ReadonlyArray<ReadonlyArray<string>>,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestText(
      `replyQuestion(${requestId})`,
      "POST",
      `/question/${encodeURIComponent(requestId)}/reply`,
      {
        cwd,
        body: { answers },
        ...(signal ? { signal } : {}),
      },
    );
  }

  async rejectQuestion(requestId: string, cwd: string, signal?: AbortSignal): Promise<void> {
    await this.requestText(
      `rejectQuestion(${requestId})`,
      "POST",
      `/question/${encodeURIComponent(requestId)}/reject`,
      { cwd, ...(signal ? { signal } : {}) },
    );
  }

  async replyForm(
    sessionId: string,
    formId: string,
    answer: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestText(
      `replyForm(${formId})`,
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
      {
        body: { answer },
        ...(signal ? { signal } : {}),
      },
    );
  }

  async cancelForm(sessionId: string, formId: string, signal?: AbortSignal): Promise<void> {
    await this.requestText(
      `cancelForm(${formId})`,
      "DELETE",
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}`,
      { ...(signal ? { signal } : {}) },
    );
  }

  async getSessionMessages(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    if (this.apiVersion === "v2") {
      const raw = await this.requestJson(
        `getSessionMessages(${sessionId})`,
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/message`,
        { ...(signal ? { signal } : {}) },
      );
      const list =
        isRecord(raw) && Array.isArray(raw.data) ? raw.data : Array.isArray(raw) ? raw : [];
      return list.filter(isRecord);
    }

    const raw = await this.requestJson(
      `getSessionMessages(${sessionId})`,
      "GET",
      `/session/${encodeURIComponent(sessionId)}/message`,
      { cwd, ...(signal ? { signal } : {}) },
    );
    const list = Array.isArray(raw) ? raw : [];
    return list.filter(isRecord);
  }

  /**
   * Returns a map of sessionId -> status ("busy" | "idle") for SSE reconnect reconciliation (#5).
   */
  async getSessionStatuses(cwd?: string, signal?: AbortSignal): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (this.apiVersion === "v2") {
      const raw = await this.requestJson("getActiveSessions(v2)", "GET", "/api/session/active", {
        ...(signal ? { signal } : {}),
      });
      const data = isRecord(raw) && isRecord(raw.data) ? raw.data : isRecord(raw) ? raw : {};
      for (const [sid, val] of Object.entries(data)) {
        if (isRecord(val) && asString(val.type)) {
          out.set(sid, asString(val.type)!);
        } else {
          out.set(sid, "running");
        }
      }
      return out;
    }

    const raw = await this.requestJson("getSessionStatuses(v1)", "GET", "/session/status", {
      ...(cwd ? { cwd } : {}),
      ...(signal ? { signal } : {}),
    });
    if (isRecord(raw)) {
      for (const [sid, val] of Object.entries(raw)) {
        if (isRecord(val) && asString(val.type)) {
          out.set(sid, asString(val.type)!);
        } else if (typeof val === "string") {
          out.set(sid, val);
        }
      }
    }
    return out;
  }

  async listPendingPermissions(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    if (this.apiVersion === "v2") {
      const raw = await this.requestJson(
        `listPendingPermissions(${sessionId})`,
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/permission`,
        { ...(signal ? { signal } : {}) },
      );
      const list = isRecord(raw) && Array.isArray(raw.data) ? raw.data : Array.isArray(raw) ? raw : [];
      return list.filter(isRecord);
    }

    const raw = await this.requestJson("listPendingPermissions(v1)", "GET", "/permission", {
      cwd,
      ...(signal ? { signal } : {}),
    });
    const list = Array.isArray(raw) ? raw : [];
    return list.filter(
      (item): item is Record<string, unknown> =>
        isRecord(item) && (asString(item.sessionID) ?? asString(item.sessionId)) === sessionId,
    );
  }

  async listPendingQuestionsOrForms(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    if (this.apiVersion === "v2") {
      const raw = await this.requestJson(
        `listPendingForms(${sessionId})`,
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/form`,
        { ...(signal ? { signal } : {}) },
      );
      const list = isRecord(raw) && Array.isArray(raw.data) ? raw.data : Array.isArray(raw) ? raw : [];
      return list.filter(isRecord);
    }

    const raw = await this.requestJson("listPendingQuestions(v1)", "GET", "/question", {
      cwd,
      ...(signal ? { signal } : {}),
    });
    const list = Array.isArray(raw) ? raw : [];
    return list.filter(
      (item): item is Record<string, unknown> =>
        isRecord(item) && (asString(item.sessionID) ?? asString(item.sessionId)) === sessionId,
    );
  }

  subscribeEvents(
    cwd: string | undefined,
    signal: AbortSignal,
    onEvent: (event: OpenCodeSseEvent) => void,
    options?: {
      readonly shouldReconnect?: () => boolean;
      readonly onReconnect?: () => void;
      readonly onError?: (err: Error) => void;
    },
  ): OpenCodeSseSubscription {
    const internalAbort = new AbortController();
    const onParentAbort = () => internalAbort.abort(signal.reason);
    if (signal.aborted) {
      internalAbort.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }

    let resolveReady!: (meta: { readonly isGlobal: boolean }) => void;
    let rejectReady!: (err: Error) => void;
    let readySettled = false;

    const ready = new Promise<{ readonly isGlobal: boolean }>((resolve, reject) => {
      resolveReady = (meta) => {
        if (!readySettled) {
          readySettled = true;
          resolve(meta);
        }
      };
      rejectReady = (err: Error) => {
        if (!readySettled) {
          readySettled = true;
          reject(err);
        }
      };
    });

    const consumeStream = async (response: Response): Promise<void> => {
      const body = response.body;
      if (!body) {
        return;
      }
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let dataLines: string[] = [];

      const flushFrame = () => {
        if (dataLines.length === 0) return;
        const rawData = dataLines.join("\n").trim();
        dataLines = [];
        if (!rawData) return;
        try {
          const parsed: unknown = JSON.parse(rawData);
          const normalized = normalizeSsePayload(parsed);
          if (normalized) {
            onEvent(normalized);
          }
        } catch {
          // Ignore malformed or non-JSON keepalive frames
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (line === "") {
              flushFrame();
              continue;
            }
            if (line.startsWith(":")) {
              continue;
            }
            if (line.startsWith("data:")) {
              const payload = line.slice(5);
              dataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
            }
          }
        }
        if (buffer.startsWith("data:")) {
          const payload = buffer.slice(5);
          dataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
        }
        flushFrame();
      } finally {
        reader.releaseLock();
      }
    };

    const fetchSseWithHeaderTimeout = async (
      url: string,
      headers: Record<string, string>,
    ): Promise<{ readonly response: Response; readonly cleanup: () => void }> => {
      // Apply timeout ONLY to initial SSE header handshake while keeping caller signal bound to stream lifetime (#12)
      const connectAbort = new AbortController();
      const onInternalAbort = () => connectAbort.abort(internalAbort.signal.reason);
      const cleanup = () => {
        internalAbort.signal.removeEventListener("abort", onInternalAbort);
      };
      if (internalAbort.signal.aborted) {
        connectAbort.abort(internalAbort.signal.reason);
      } else {
        internalAbort.signal.addEventListener("abort", onInternalAbort, { once: true });
      }

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        connectAbort.abort(new Error(`OpenCode SSE connect timed out after ${this.sseConnectTimeoutMs}ms`));
      }, this.sseConnectTimeoutMs);

      try {
        const res = await fetch(url, {
          method: "GET",
          headers,
          signal: connectAbort.signal,
        });
        clearTimeout(timer);
        return { response: res, cleanup };
      } catch (err) {
        clearTimeout(timer);
        cleanup();
        if (timedOut) {
          throw new Error(`OpenCode SSE connect timed out after ${this.sseConnectTimeoutMs}ms`);
        }
        throw err;
      }
    };

    const connectOnce = async (): Promise<{
      readonly response: Response;
      readonly isGlobal: boolean;
      readonly cleanup: () => void;
    }> => {
      const headers: Record<string, string> = {
        accept: "text/event-stream",
      };
      if (this.authHeader) {
        headers.authorization = this.authHeader;
      }

      if (this.apiVersion === "v2") {
        const { response: res, cleanup } = await fetchSseWithHeaderTimeout(
          this.buildUrl("/api/event"),
          headers,
        );
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          cleanup();
          throw new OpenCodeHttpError("subscribeEvents(/api/event)", res.status, text);
        }
        return { response: res, isGlobal: true, cleanup };
      }

      if (cwd) {
        headers["x-opencode-directory"] = encodeDirectoryHeader(cwd);
      }

      const primaryUrl = cwd ? this.buildUrl("/event", cwd) : this.buildUrl("/global/event");
      const { response: res, cleanup } = await fetchSseWithHeaderTimeout(primaryUrl, headers);

      if (res.status === 404 && cwd) {
        await res.body?.cancel().catch(() => {});
        cleanup();
        const fallbackUrl = this.buildUrl("/global/event");
        const fallback = await fetchSseWithHeaderTimeout(fallbackUrl, headers);
        if (!fallback.response.ok) {
          const text = await fallback.response.text().catch(() => "");
          fallback.cleanup();
          throw new OpenCodeHttpError(
            "subscribeEvents(/global/event)",
            fallback.response.status,
            text,
          );
        }
        return { response: fallback.response, isGlobal: true, cleanup: fallback.cleanup };
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        cleanup();
        throw new OpenCodeHttpError("subscribeEvents(/event)", res.status, text);
      }

      return { response: res, isGlobal: !cwd, cleanup };
    };

    const done = (async () => {
      let connectionCount = 0;
      try {
        while (!internalAbort.signal.aborted) {
          let cleanupConnection: (() => void) | undefined;
          try {
            const { response, isGlobal, cleanup } = await connectOnce();
            cleanupConnection = cleanup;
            connectionCount += 1;
            resolveReady({ isGlobal });
            if (connectionCount > 1) {
              options?.onReconnect?.();
            }
            await consumeStream(response);
          } catch (err) {
            if (internalAbort.signal.aborted) {
              break;
            }
            const error = err instanceof Error ? err : new Error(String(err));
            if (!readySettled) {
              rejectReady(error);
              return;
            }
            options?.onError?.(error);
          } finally {
            // Always detach abort listener after each SSE connection finishes (#10)
            cleanupConnection?.();
          }

          if (internalAbort.signal.aborted) {
            break;
          }
          if (options?.shouldReconnect && !options.shouldReconnect()) {
            break;
          }

          // Properly detach abort listener when timer fires normally (#21)
          await new Promise<void>((resolve) => {
            const onAbortWait = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              internalAbort.signal.removeEventListener("abort", onAbortWait);
              resolve();
            }, this.reconnectDelayMs);
            internalAbort.signal.addEventListener("abort", onAbortWait, { once: true });
          });
        }
      } finally {
        signal.removeEventListener("abort", onParentAbort);
        if (!readySettled) {
          rejectReady(new Error("SSE subscription closed before connecting"));
        }
      }
    })();

    return {
      ready,
      done,
      internalSignal: internalAbort.signal,
      close: () => {
        internalAbort.abort();
      },
    };
  }

  private buildUrl(routePath: string, cwd?: string): string {
    const url = new URL(`${this.baseUrl}${routePath}`);
    if (cwd) {
      url.searchParams.set("directory", cwd);
    }
    return url.toString();
  }

  /**
   * Executes fetch AND reads the full response body while keeping the timeout and abort listener active (#12).
   */
  private async fetchWithTimeout(
    operation: string,
    method: string,
    routePath: string,
    options: {
      readonly cwd?: string;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly contentType: string | null;
    readonly text: string;
  }> {
    const headers: Record<string, string> = {};
    if (this.authHeader) {
      headers.authorization = this.authHeader;
    }
    if (options.cwd) {
      headers["x-opencode-directory"] = encodeDirectoryHeader(options.cwd);
    }
    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyStr = JSON.stringify(options.body);
    }

    const effectiveTimeoutMs = Math.max(100, options.timeoutMs ?? this.requestTimeoutMs);
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(
        new Error(`OpenCode ${operation} timed out after ${effectiveTimeoutMs}ms`),
      );
    }, effectiveTimeoutMs);

    const onExternalAbort = () => timeoutController.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) {
        timeoutController.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      const response = await fetch(this.buildUrl(routePath, options.cwd), {
        method,
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
        signal: timeoutController.signal,
      });

      const text = await response.text();
      return {
        ok: response.ok,
        status: response.status,
        contentType: response.headers.get("content-type"),
        text,
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  private async requestText(
    operation: string,
    method: string,
    routePath: string,
    options: {
      readonly cwd?: string;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<string> {
    const res = await this.fetchWithTimeout(operation, method, routePath, options);
    if (!res.ok) {
      throw new OpenCodeHttpError(operation, res.status, res.text);
    }
    return res.text;
  }

  private async requestJson(
    operation: string,
    method: string,
    routePath: string,
    options: {
      readonly cwd?: string;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<unknown> {
    const text = await this.requestText(operation, method, routePath, options);
    if (!text.trim()) {
      return {};
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`OpenCode ${operation} returned invalid JSON`);
    }
  }
}
