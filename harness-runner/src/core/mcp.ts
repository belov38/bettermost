import * as net from "node:net";

export const DEFAULT_BETTERMOST_MCP_SERVER_NAME = "bettermost";

export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpConfigError";
  }
}

export interface TurnMcpConfig {
  readonly url: string;
  readonly bearerToken: string;
  readonly serverName: string;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    (net.isIPv4(normalized) && normalized.startsWith("127."))
  );
}

export function validateMcpUrl(rawUrl: string, allowInsecureHttp = false): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new McpConfigError("mcp_url must be a non-empty URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new McpConfigError("mcp_url is not a valid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new McpConfigError(
      `Unsupported mcp_url protocol "${parsed.protocol}"; expected https:// or http://`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new McpConfigError("mcp_url must not contain embedded user credentials");
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureHttp) {
    throw new McpConfigError(
      `Refusing plaintext http:// mcp_url for non-loopback host "${parsed.hostname}"`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

export function buildTurnMcpConfig(options: {
  readonly mcpUrl?: string;
  readonly scopedRunToken?: string;
  readonly allowInsecureHttp?: boolean;
  readonly serverName?: string;
}): TurnMcpConfig | undefined {
  const rawUrl = options.mcpUrl?.trim();
  const rawToken = options.scopedRunToken?.trim();
  if (!rawUrl || !rawToken) {
    return undefined;
  }
  const url = validateMcpUrl(rawUrl, options.allowInsecureHttp ?? false);
  if (/[\r\n]/.test(rawToken)) {
    throw new McpConfigError("scoped_run_token contains invalid header characters");
  }
  const serverName = options.serverName?.trim() || DEFAULT_BETTERMOST_MCP_SERVER_NAME;
  return {
    url,
    bearerToken: rawToken,
    serverName,
  };
}
