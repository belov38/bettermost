import { redactSecrets } from "../../core/redact.js";
import type { AgentProviderModel } from "../../protocol/types.js";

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

export interface OpenCodeHealthResponse {
  readonly healthy: boolean;
  readonly version?: string;
}

export interface OpenCodeSession {
  readonly id: string;
  readonly directory?: string;
}

export interface OpenCodePromptBody {
  readonly parts: ReadonlyArray<Record<string, unknown>>;
  readonly model?: {
    readonly providerID: string;
    readonly modelID: string;
  };
  readonly agent?: string;
}

export interface OpenCodeSseEvent {
  readonly type: string;
  readonly properties: Record<string, unknown>;
  readonly directory?: string;
}

export interface OpenCodeSseSubscription {
  readonly ready: Promise<void>;
  readonly done: Promise<void>;
  readonly close: () => void;
}

export interface OpenCodeClientOptions {
  readonly baseUrl: string;
  readonly password?: string;
  readonly requestTimeoutMs?: number;
  readonly reconnectDelayMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_DELAY_MS = 250;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function makeBasicAuthHeader(password: string | undefined): string | undefined {
  if (!password) {
    return undefined;
  }
  return `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
}

function normalizeSsePayload(raw: unknown): OpenCodeSseEvent | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  // /global/event wraps events in { directory, payload: { type, properties } }
  if (isRecord(raw.payload) && typeof raw.payload.type === "string") {
    return {
      type: raw.payload.type,
      properties: isRecord(raw.payload.properties) ? raw.payload.properties : {},
      ...(asString(raw.directory) ? { directory: asString(raw.directory) } : {}),
    };
  }
  if (typeof raw.type === "string") {
    return {
      type: raw.type,
      properties: isRecord(raw.properties)
        ? raw.properties
        : isRecord(raw.data)
          ? raw.data
          : {},
      ...(asString(raw.directory) ? { directory: asString(raw.directory) } : {}),
    };
  }
  return undefined;
}

function parseProviderModels(raw: unknown): AgentProviderModel[] {
  if (!isRecord(raw)) {
    return [];
  }

  const allProviders = Array.isArray(raw.all)
    ? raw.all
    : Array.isArray(raw.providers)
      ? raw.providers
      : [];
  const connectedSet = new Set<string>(
    Array.isArray(raw.connected)
      ? raw.connected.filter((v): v is string => typeof v === "string")
      : [],
  );
  const defaults = isRecord(raw.default) ? raw.default : {};

  const models: AgentProviderModel[] = [];
  let assignedDefault = false;

  for (const prov of allProviders) {
    if (!isRecord(prov)) continue;
    const providerId = asString(prov.id);
    if (!providerId) continue;
    if (connectedSet.size > 0 && !connectedSet.has(providerId)) continue;

    const providerName = asString(prov.name) ?? providerId;
    const defaultModelForProvider = asString(defaults[providerId]);
    const rawModels = isRecord(prov.models) ? prov.models : {};

    for (const [modelKey, modelVal] of Object.entries(rawModels)) {
      if (!isRecord(modelVal)) continue;
      const modelId = asString(modelVal.id) ?? modelKey;
      const fullId = `${providerId}/${modelId}`;
      const modelName = asString(modelVal.name) ?? modelId;
      const limit = isRecord(modelVal.limit) ? modelVal.limit : undefined;
      const contextWindow = typeof limit?.context === "number" ? limit.context : undefined;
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

export class OpenCodeClient {
  readonly baseUrl: string;
  private readonly authHeader?: string;
  private readonly requestTimeoutMs: number;
  private readonly reconnectDelayMs: number;

  constructor(options: OpenCodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authHeader = makeBasicAuthHeader(options.password);
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.reconnectDelayMs = Math.max(50, options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS);
  }

  async health(signal?: AbortSignal): Promise<OpenCodeHealthResponse> {
    const res = await this.requestJson("health", "GET", "/global/health", {
      ...(signal ? { signal } : {}),
    });
    if (!isRecord(res)) {
      return { healthy: false };
    }
    return {
      healthy: res.healthy === true,
      ...(asString(res.version) ? { version: asString(res.version) } : {}),
    };
  }

  async listModels(cwd?: string, signal?: AbortSignal): Promise<AgentProviderModel[]> {
    try {
      const data = await this.requestJson("listProviders", "GET", "/provider", {
        ...(cwd ? { cwd } : {}),
        ...(signal ? { signal } : {}),
      });
      return parseProviderModels(data);
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 404) {
        const data = await this.requestJson("listConfigProviders", "GET", "/config/providers", {
          ...(cwd ? { cwd } : {}),
          ...(signal ? { signal } : {}),
        });
        return parseProviderModels(data);
      }
      throw err;
    }
  }

  async createSession(
    cwd: string,
    options?: { readonly title?: string; readonly permission?: ReadonlyArray<Record<string, unknown>> },
  ): Promise<OpenCodeSession> {
    const body: Record<string, unknown> = {};
    if (options?.title) body.title = options.title;
    if (options?.permission) body.permission = options.permission;

    const data = await this.requestJson("createSession", "POST", "/session", {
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
    try {
      const data = await this.requestJson(
        `getSession(${sessionId})`,
        "GET",
        `/session/${encodeURIComponent(sessionId)}`,
        { cwd },
      );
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

  async promptAsync(sessionId: string, cwd: string, body: OpenCodePromptBody): Promise<void> {
    await this.requestRaw(
      `promptAsync(${sessionId})`,
      "POST",
      `/session/${encodeURIComponent(sessionId)}/prompt_async`,
      { cwd, body },
    );
  }

  async abortSession(sessionId: string, cwd: string): Promise<void> {
    await this.requestRaw(
      `abortSession(${sessionId})`,
      "POST",
      `/session/${encodeURIComponent(sessionId)}/abort`,
      { cwd },
    );
  }

  async replyPermission(
    sessionId: string,
    requestId: string,
    cwd: string,
    reply: "once" | "always" | "reject",
    message?: string,
  ): Promise<void> {
    try {
      await this.requestRaw(
        `replyPermission(${requestId})`,
        "POST",
        `/permission/${encodeURIComponent(requestId)}/reply`,
        {
          cwd,
          body: {
            reply,
            ...(message ? { message } : {}),
          },
        },
      );
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 404) {
        // Fallback to OpenCode v1 permission endpoint
        await this.requestRaw(
          `replyPermissionV1(${requestId})`,
          "POST",
          `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
          {
            cwd,
            body: {
              response: reply,
              ...(message ? { message } : {}),
            },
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
  ): Promise<void> {
    await this.requestRaw(
      `replyQuestion(${requestId})`,
      "POST",
      `/question/${encodeURIComponent(requestId)}/reply`,
      {
        cwd,
        body: { answers },
      },
    );
  }

  async rejectQuestion(requestId: string, cwd: string): Promise<void> {
    await this.requestRaw(
      `rejectQuestion(${requestId})`,
      "POST",
      `/question/${encodeURIComponent(requestId)}/reject`,
      { cwd },
    );
  }

  subscribeEvents(
    cwd: string,
    signal: AbortSignal,
    onEvent: (event: OpenCodeSseEvent) => void,
    options?: {
      readonly shouldReconnect?: () => boolean;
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

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    let readySettled = false;

    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = () => {
        if (!readySettled) {
          readySettled = true;
          resolve();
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

    const connectOnce = async (): Promise<Response> => {
      const headers: Record<string, string> = {
        accept: "text/event-stream",
        "x-opencode-directory": cwd,
      };
      if (this.authHeader) {
        headers.authorization = this.authHeader;
      }

      const primaryUrl = this.buildUrl("/event", cwd);
      const res = await fetch(primaryUrl, {
        method: "GET",
        headers,
        signal: internalAbort.signal,
      });

      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        const fallbackUrl = this.buildUrl("/global/event", cwd);
        const fallbackRes = await fetch(fallbackUrl, {
          method: "GET",
          headers,
          signal: internalAbort.signal,
        });
        if (!fallbackRes.ok) {
          const text = await fallbackRes.text().catch(() => "");
          throw new OpenCodeHttpError("subscribeEvents(/global/event)", fallbackRes.status, text);
        }
        return fallbackRes;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new OpenCodeHttpError("subscribeEvents(/event)", res.status, text);
      }

      return res;
    };

    const done = (async () => {
      try {
        while (!internalAbort.signal.aborted) {
          try {
            const response = await connectOnce();
            resolveReady();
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
          }

          if (internalAbort.signal.aborted) {
            break;
          }
          if (options?.shouldReconnect && !options.shouldReconnect()) {
            break;
          }

          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.reconnectDelayMs);
            const onAbortWait = () => {
              clearTimeout(timer);
              resolve();
            };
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

  private async requestRaw(
    operation: string,
    method: string,
    routePath: string,
    options: {
      readonly cwd?: string;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.authHeader) {
      headers.authorization = this.authHeader;
    }
    if (options.cwd) {
      headers["x-opencode-directory"] = options.cwd;
    }
    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyStr = JSON.stringify(options.body);
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`OpenCode ${operation} timed out after ${this.requestTimeoutMs}ms`));
    }, this.requestTimeoutMs);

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

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new OpenCodeHttpError(operation, response.status, text);
      }

      return response;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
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
    const response = await this.requestRaw(operation, method, routePath, options);
    const text = await response.text();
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
