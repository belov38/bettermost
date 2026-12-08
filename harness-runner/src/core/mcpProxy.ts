import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { TurnMcpConfig } from "./mcp.js";

const MAX_MCP_REQUEST_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap
const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
] as const;
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "mcp-session-id",
  "mcp-protocol-version",
  "allow",
] as const;

interface ActiveTurnUpstream {
  readonly runId: string;
  readonly upstream: TurnMcpConfig;
}

interface ThreadMcpRoute {
  readonly threadId: string;
  readonly routeId: string;
  readonly localBearerToken: string;
  active?: ActiveTurnUpstream;
}

export interface LocalMcpProxyOptions {
  readonly fetchImpl?: typeof fetch;
  readonly log?: (
    level: "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

function timingSafeBearerMatch(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  const token = match?.[1];
  if (!token) {
    return false;
  }
  const provided = Buffer.from(token, "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(provided, expected);
}

function writeJsonError(
  res: http.ServerResponse,
  statusCode: number,
  id: string,
  message: string,
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const payload = JSON.stringify({
    id,
    message,
    detailed_error: "",
    status_code: statusCode,
  });
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readRequestBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error("Request body exceeds maximum allowed size");
        err.name = "PayloadTooLargeError";
        fail(err);
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total));
    });

    req.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    req.on("aborted", () => fail(new Error("Request aborted")));
  });
}

/**
 * Local loopback HTTP proxy that decouples long-lived agent MCP client configs
 * (such as `codex app-server`'s cached Streamable HTTP client across resumed turns)
 * from short-lived, single-run Bettermost `bmrt_` scoped tokens.
 *
 * Each thread receives a stable `http://127.0.0.1:<port>/mcp/<routeId>` URL and
 * local bearer token, while the proxy dynamically injects the active turn's fresh
 * upstream `bmrt_` bearer token on every request and clears it as soon as the turn
 * settles. The real `bmrt_` token is never persisted into driver configs or logs.
 */
export class LocalMcpProxy {
  private readonly fetchImpl: typeof fetch;
  private readonly log?: LocalMcpProxyOptions["log"];
  private readonly routesByThread = new Map<string, ThreadMcpRoute>();
  private readonly routesById = new Map<string, ThreadMcpRoute>();
  private readonly shutdownAbort = new AbortController();

  private server: http.Server | undefined;
  private listenPort: number | undefined;
  private startPromise: Promise<number> | undefined;
  private closed = false;

  constructor(options: LocalMcpProxyOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.log = options.log;
  }

  async activateTurn(
    threadId: string,
    runId: string,
    upstream: TurnMcpConfig,
  ): Promise<TurnMcpConfig> {
    if (this.closed) {
      throw new Error("LocalMcpProxy is closed");
    }
    const port = await this.ensureStarted();
    let route = this.routesByThread.get(threadId);
    if (!route) {
      const routeId = crypto.randomBytes(16).toString("hex");
      const localBearerToken = `bmlm_${crypto.randomBytes(24).toString("hex")}`;
      route = {
        threadId,
        routeId,
        localBearerToken,
      };
      this.routesByThread.set(threadId, route);
      this.routesById.set(routeId, route);
    }
    route.active = { runId, upstream };
    return {
      url: `http://127.0.0.1:${port}/mcp/${route.routeId}`,
      bearerToken: route.localBearerToken,
      serverName: upstream.serverName,
    };
  }

  deactivateRun(threadId: string, runId: string): void {
    const route = this.routesByThread.get(threadId);
    if (route?.active?.runId === runId) {
      route.active = undefined;
    }
  }

  clearThreadActiveTurn(threadId: string): void {
    const route = this.routesByThread.get(threadId);
    if (route) {
      route.active = undefined;
    }
  }

  releaseThread(threadId: string): void {
    const route = this.routesByThread.get(threadId);
    if (!route) {
      return;
    }
    route.active = undefined;
    this.routesByThread.delete(threadId);
    this.routesById.delete(route.routeId);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.shutdownAbort.abort(new Error("LocalMcpProxy closed"));
    this.routesByThread.clear();
    this.routesById.clear();

    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }

    const srv = this.server;
    this.server = undefined;
    this.listenPort = undefined;
    if (!srv) {
      return;
    }

    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      if (typeof srv.closeAllConnections === "function") {
        srv.closeAllConnections();
      }
    });
  }

  private async ensureStarted(): Promise<number> {
    if (this.listenPort !== undefined) {
      return this.listenPort;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      srv.once("error", (err) => {
        this.startPromise = undefined;
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== "number") {
          srv.close();
          this.startPromise = undefined;
          reject(new Error("Failed to resolve LocalMcpProxy loopback port"));
          return;
        }
        this.server = srv;
        this.listenPort = addr.port;
        resolve(addr.port);
      });
    });

    return this.startPromise;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rawUrl = req.url ?? "";
    const pathname = rawUrl.split("?")[0] ?? "";
    const match = /^\/mcp\/([a-f0-9]{32})$/.exec(pathname);
    const routeId = match?.[1];
    if (!routeId) {
      writeJsonError(res, 404, "api.agent_harness.mcp_proxy.not_found", "Unknown MCP proxy route.");
      return;
    }

    const route = this.routesById.get(routeId);
    if (!route) {
      writeJsonError(
        res,
        401,
        "api.agent_harness.scoped_token.invalid.app_error",
        "Invalid, expired, or revoked scoped run token.",
      );
      return;
    }

    const authHeader =
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    if (!timingSafeBearerMatch(authHeader, route.localBearerToken)) {
      writeJsonError(
        res,
        401,
        "api.agent_harness.scoped_token.invalid.app_error",
        "Invalid, expired, or revoked scoped run token.",
      );
      return;
    }

    const active = route.active;
    if (!active) {
      writeJsonError(
        res,
        401,
        "api.agent_harness.scoped_token.invalid.app_error",
        "Invalid, expired, or revoked scoped run token.",
      );
      return;
    }

    const method = (req.method ?? "POST").toUpperCase();
    let body: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      try {
        body = await readRequestBody(req, MAX_MCP_REQUEST_BODY_BYTES);
      } catch (err) {
        if (err instanceof Error && err.name === "PayloadTooLargeError") {
          writeJsonError(
            res,
            413,
            "api.agent_harness.mcp_proxy.payload_too_large",
            "MCP request body exceeds maximum allowed size.",
          );
          return;
        }
        writeJsonError(
          res,
          400,
          "api.agent_harness.mcp_proxy.bad_request",
          "Failed to read MCP request body.",
        );
        return;
      }
    }

    const upstreamHeaders = new Headers();
    upstreamHeaders.set("Authorization", `Bearer ${active.upstream.bearerToken}`);
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const val = req.headers[name];
      if (typeof val === "string" && val.trim()) {
        upstreamHeaders.set(name, val);
      } else if (Array.isArray(val) && val.length > 0) {
        upstreamHeaders.set(name, val.join(", "));
      }
    }

    const reqAbort = new AbortController();
    const onShutdown = () => reqAbort.abort(this.shutdownAbort.signal.reason);
    const onResClose = () => {
      if (!res.writableEnded) {
        reqAbort.abort(new Error("Client disconnected"));
      }
    };
    this.shutdownAbort.signal.addEventListener("abort", onShutdown, { once: true });
    res.once("close", onResClose);

    try {
      const upstreamRes = await this.fetchImpl(active.upstream.url, {
        method,
        headers: upstreamHeaders,
        ...(body !== undefined && body.length > 0 ? { body: new Uint8Array(body) } : {}),
        redirect: "error",
        signal: reqAbort.signal,
      });

      const responseBody = Buffer.from(await upstreamRes.arrayBuffer());
      if (res.headersSent || res.writableEnded) {
        return;
      }

      const outHeaders: Record<string, string | number> = {};
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const val = upstreamRes.headers.get(name);
        if (val !== null) {
          outHeaders[name] = val;
        }
      }
      if (responseBody.length > 0 || (upstreamRes.status !== 204 && upstreamRes.status !== 304)) {
        outHeaders["content-length"] = responseBody.length;
      }

      res.writeHead(upstreamRes.status, outHeaders);
      res.end(responseBody);
    } catch (err) {
      this.log?.("warn", "LocalMcpProxy upstream request failed", {
        threadId: route.threadId,
        runId: active.runId,
        error: err instanceof Error ? err.message : String(err),
      });
      writeJsonError(
        res,
        502,
        "api.agent_harness.mcp_proxy.upstream_error",
        "Failed to reach upstream Bettermost MCP endpoint.",
      );
    } finally {
      this.shutdownAbort.signal.removeEventListener("abort", onShutdown);
      res.removeListener("close", onResClose);
    }
  }
}
