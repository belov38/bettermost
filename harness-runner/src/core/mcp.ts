import * as net from "node:net";

export const DEFAULT_BETTERMOST_MCP_SERVER_NAME = "bettermost";

/**
 * Compact system-level Cowork guidance appended whenever the Bettermost MCP server
 * is attached to a run, so agents proactively publish interactive HTML widgets via
 * `html_render` and manage recurring tasks via `bettermost_schedule_task` without
 * requiring users to mention internal tool names or markers.
 */
export const BETTERMOST_COWORK_INSTRUCTIONS = [
  "<bettermost_cowork_instructions>",
  "- Visuals & HTML widgets: When a chart, dashboard, comparison table, diagram, timeline, or interactive UI would communicate better than prose (or whenever the user asks for a visual/widget/dashboard), build a self-contained strictly declarative HTML + inline CSS + inline SVG document (zero JavaScript, no external URLs, using Bettermost CSS variables `--bm-bg`, `--bm-surface`, `--bm-fg`, `--bm-muted`, `--bm-border`, `--bm-accent`, `--bm-chart-1..6`, responsive for 360px+ mobile screens), validate with `html_preview` if needed, and publish it with `html_render`. The rendered widget appears automatically inline in your reply — do not paste raw HTML or JSON markers.",
  "- Recurring schedules: When the user asks to run a task periodically on a schedule, manage it with `bettermost_schedule_task` (create, list, pause, resume, delete).",
  "</bettermost_cowork_instructions>",
].join("\n");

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
