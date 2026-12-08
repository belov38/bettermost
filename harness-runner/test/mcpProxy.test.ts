import { afterEach, describe, expect, it } from "vitest";

import { LocalMcpProxy } from "../src/core/mcpProxy.js";

describe("LocalMcpProxy", () => {
  const proxies: LocalMcpProxy[] = [];

  afterEach(async () => {
    while (proxies.length > 0) {
      const proxy = proxies.pop();
      await proxy?.close();
    }
  });

  it("reuses stable loopback URL and local token across turns while injecting fresh upstream bmrt_ tokens", async () => {
    const upstreamCalls: Array<{
      url: string;
      method: string;
      auth: string | null;
      proto: string | null;
      body: string;
    }> = [];

    const proxy = new LocalMcpProxy({
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const bodyBytes = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
        upstreamCalls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: headers.get("authorization"),
          proto: headers.get("mcp-protocol-version"),
          body: bodyBytes.toString("utf8"),
        });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "mcp-session-id": "sess-123",
          },
        });
      }) as typeof fetch,
    });
    proxies.push(proxy);

    const upstreamUrl = "https://chat.example.com/api/v4/harness/mcp";
    const token1 = "bmrt_turn1payload.signature1111111111";
    const token2 = "bmrt_turn2payload.signature2222222222";

    // Turn 1
    const cfg1 = await proxy.activateTurn("th_1", "run_1", {
      url: upstreamUrl,
      bearerToken: token1,
      serverName: "bettermost",
    });
    expect(cfg1.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]{32}$/);
    expect(cfg1.bearerToken).toMatch(/^bmlm_[a-f0-9]{48}$/);
    expect(cfg1.bearerToken).not.toBe(token1);
    expect(cfg1.serverName).toBe("bettermost");

    const res1 = await fetch(cfg1.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg1.bearerToken}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-03-26",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("mcp-session-id")).toBe("sess-123");
    expect(await res1.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0]).toEqual({
      url: upstreamUrl,
      method: "POST",
      auth: `Bearer ${token1}`,
      proto: "2025-03-26",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    // Turn 1 settles -> stale call from cached client is rejected immediately without hitting upstream
    proxy.deactivateRun("th_1", "run_1");
    const resBetween = await fetch(cfg1.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg1.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }),
    });
    expect(resBetween.status).toBe(401);
    expect(upstreamCalls).toHaveLength(1);

    // Turn 2 on same thread -> exact same loopback URL & local bearer token, fresh upstream token2
    const cfg2 = await proxy.activateTurn("th_1", "run_2", {
      url: upstreamUrl,
      bearerToken: token2,
      serverName: "bettermost",
    });
    expect(cfg2.url).toBe(cfg1.url);
    expect(cfg2.bearerToken).toBe(cfg1.bearerToken);

    const res2 = await fetch(cfg1.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg1.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "html_render" } }),
    });
    expect(res2.status).toBe(200);
    expect(upstreamCalls).toHaveLength(2);
    expect(upstreamCalls[1]?.auth).toBe(`Bearer ${token2}`);

    // Late deactivateRun for run_1 must NOT clear active run_2
    proxy.deactivateRun("th_1", "run_1");
    const res2StillActive = await fetch(cfg1.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg1.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(res2StillActive.status).toBe(200);
    expect(upstreamCalls).toHaveLength(3);

    // clearThreadActiveTurn immediately revokes access for a follow-up turn without MCP
    proxy.clearThreadActiveTurn("th_1");
    const resNoMcp = await fetch(cfg1.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg1.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(resNoMcp.status).toBe(401);
    expect(upstreamCalls).toHaveLength(3);
  });

  it("rejects wrong local bearer token, unknown routes, and released threads", async () => {
    let upstreamHit = false;
    const proxy = new LocalMcpProxy({
      fetchImpl: (async () => {
        upstreamHit = true;
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    proxies.push(proxy);

    const cfg = await proxy.activateTurn("th_sec", "run_sec", {
      url: "https://chat.example.com/api/v4/harness/mcp",
      bearerToken: "bmrt_secretpayload.signature1234567890",
      serverName: "bettermost",
    });

    const wrongToken = await fetch(cfg.url, {
      method: "POST",
      headers: { Authorization: "Bearer wrong_token" },
      body: "{}",
    });
    expect(wrongToken.status).toBe(401);

    const missingToken = await fetch(cfg.url, { method: "POST", body: "{}" });
    expect(missingToken.status).toBe(401);

    const badPath = await fetch(cfg.url.replace(/\/mcp\/.*$/, "/other"), {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bearerToken}` },
      body: "{}",
    });
    expect(badPath.status).toBe(404);

    proxy.releaseThread("th_sec");
    const afterRelease = await fetch(cfg.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bearerToken}` },
      body: "{}",
    });
    expect(afterRelease.status).toBe(401);
    expect(upstreamHit).toBe(false);
  });
});
