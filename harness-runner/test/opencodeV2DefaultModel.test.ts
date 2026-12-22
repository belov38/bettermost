import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { OpenCodeClient } from "../src/drivers/opencode/client.js";

const MODELS = {
  data: [
    { id: "big-pickle", providerID: "opencode", name: "Big Pickle", enabled: true },
    { id: "claude-sonnet-5", providerID: "anthropic", name: "Sonnet", enabled: true },
  ],
};

describe("OpenCode 2 default model (adapted from T3 Code #60284)", () => {
  let server: http.Server | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function serve(defaultRoute: (res: http.ServerResponse) => void): Promise<string> {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(MODELS));
        return;
      }
      if (url.pathname === "/api/model/default") {
        defaultRoute(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  it("marks the model OpenCode itself starts new sessions with", async () => {
    const baseUrl = await serve((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ location: { directory: "/w" }, data: MODELS.data[1] }));
    });
    const models = await new OpenCodeClient({ baseUrl, apiVersion: "v2" }).listModels("/w");
    expect(models.map((m) => [m.id, m.is_default])).toEqual([
      ["opencode/big-pickle", undefined],
      ["anthropic/claude-sonnet-5", true],
    ]);
  });

  it("still lists models when the default read fails or hangs", async () => {
    let baseUrl = await serve((res) => {
      res.writeHead(404);
      res.end();
    });
    let models = await new OpenCodeClient({ baseUrl, apiVersion: "v2" }).listModels();
    expect(models.some((m) => m.is_default)).toBe(false);
    expect(models).toHaveLength(2);

    await new Promise<void>((resolve) => server!.close(() => resolve()));
    baseUrl = await serve(() => {
      // Never answers.
    });
    const started = Date.now();
    models = await new OpenCodeClient({ baseUrl, apiVersion: "v2" }).listModels();
    expect(models).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(3_000);
    server!.closeAllConnections();
  });
});
