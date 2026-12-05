import { describe, expect, it } from "vitest";

import {
  buildTurnMcpConfig,
  DEFAULT_BETTERMOST_MCP_SERVER_NAME,
  McpConfigError,
  validateMcpUrl,
} from "../src/core/mcp.js";

describe("core/mcp", () => {
  it("builds TurnMcpConfig for valid https URL and scoped bmrt_ token", () => {
    const cfg = buildTurnMcpConfig({
      mcpUrl: "https://chat.example.com/api/v4/harness/mcp/",
      scopedRunToken: "bmrt_payload.signature1234567890",
    });

    expect(cfg).toEqual({
      url: "https://chat.example.com/api/v4/harness/mcp",
      bearerToken: "bmrt_payload.signature1234567890",
      serverName: DEFAULT_BETTERMOST_MCP_SERVER_NAME,
    });
  });

  it("returns undefined when mcpUrl or scopedRunToken is missing", () => {
    expect(buildTurnMcpConfig({ mcpUrl: "https://chat.example.com/api/v4/harness/mcp" })).toBeUndefined();
    expect(buildTurnMcpConfig({ scopedRunToken: "bmrt_payload.signature1234567890" })).toBeUndefined();
    expect(buildTurnMcpConfig({})).toBeUndefined();
  });

  it("allows loopback http:// URLs and rejects remote plaintext http:// unless allowInsecureHttp is true", () => {
    expect(validateMcpUrl("http://127.0.0.1:8065/api/v4/harness/mcp")).toBe(
      "http://127.0.0.1:8065/api/v4/harness/mcp",
    );
    expect(validateMcpUrl("http://localhost:8065/api/v4/harness/mcp")).toBe(
      "http://localhost:8065/api/v4/harness/mcp",
    );

    expect(() => validateMcpUrl("http://chat.example.com/api/v4/harness/mcp")).toThrow(
      McpConfigError,
    );
    expect(validateMcpUrl("http://chat.example.com/api/v4/harness/mcp", true)).toBe(
      "http://chat.example.com/api/v4/harness/mcp",
    );
  });

  it("rejects non-http protocols, embedded credentials, and header-injecting tokens", () => {
    expect(() => validateMcpUrl("file:///etc/passwd")).toThrow(McpConfigError);
    expect(() => validateMcpUrl("https://user:pass@chat.example.com/api/v4/harness/mcp")).toThrow(
      McpConfigError,
    );
    expect(() =>
      buildTurnMcpConfig({
        mcpUrl: "https://chat.example.com/api/v4/harness/mcp",
        scopedRunToken: "bmrt_abc\r\nX-Injected: 1",
      }),
    ).toThrow(McpConfigError);
  });
});
