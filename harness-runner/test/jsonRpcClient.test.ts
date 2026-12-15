import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import {
  JsonRpcClient,
  JsonRpcError,
  MAX_CONSECUTIVE_STRAY_LINES,
  redactSecrets,
} from "../src/drivers/codex/jsonRpcClient.js";

describe("JsonRpcClient", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  it("correlates concurrent client requests, handles errors, notifications, and bidirectional server requests", async () => {
    // Real Node child process speaking NDJSON JSON-RPC over stdio
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      let serverReqResolve;
      let splitPending = false;
      const deferredWrites = [];
      const writeFrame = (frame) => {
        if (splitPending) {
          deferredWrites.push(frame);
        } else {
          process.stdout.write(frame);
        }
      };
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "slow") {
          setTimeout(() => {
            writeFrame(JSON.stringify({ id: msg.id, result: { echoed: msg.params.val } }) + "\\n");
          }, 40);
        } else if (msg.method === "fast") {
          // Split output into two chunks to test line reassembly without interleaving another frame mid-line
          const raw = JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n";
          splitPending = true;
          process.stdout.write(raw.slice(0, 10));
          setTimeout(() => {
            process.stdout.write(raw.slice(10));
            splitPending = false;
            while (deferredWrites.length > 0) {
              process.stdout.write(deferredWrites.shift());
            }
          }, 5);
        } else if (msg.method === "fail") {
          writeFrame(JSON.stringify({ id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
        } else if (msg.method === "trigger_bidirectional") {
          writeFrame(JSON.stringify({ method: "server/notify", params: { step: 1 } }) + "\\n");
          writeFrame(JSON.stringify({ id: "srv_req_1", method: "ask/client", params: { q: "allow?" } }) + "\\n");
          serverReqResolve = (res) => {
            writeFrame(JSON.stringify({ id: msg.id, result: { clientAnswered: res } }) + "\\n");
          };
        } else if (msg.id === "srv_req_1" && serverReqResolve) {
          serverReqResolve(msg.result);
        }
      });
    `;

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    const notifications: Array<{ method: string; params: unknown }> = [];
    const client = new JsonRpcClient({
      child,
      onNotification: (method, params) => {
        notifications.push({ method, params });
      },
      onRequest: async (method, params) => {
        if (method === "ask/client") {
          return { decision: "approved", received: params };
        }
        throw new Error(`Unexpected method ${method}`);
      },
    });

    // Fire slow and fast concurrently; fast resolves before slow
    const [slowRes, fastRes] = await Promise.all([
      client.request<{ echoed: string }>("slow", { val: "hello" }),
      client.request<{ ok: boolean }>("fast", {}),
    ]);
    expect(slowRes).toEqual({ echoed: "hello" });
    expect(fastRes).toEqual({ ok: true });

    // JSON-RPC error response
    await expect(client.request("fail")).rejects.toThrow(JsonRpcError);
    try {
      await client.request("fail");
    } catch (err) {
      expect(err).toBeInstanceOf(JsonRpcError);
      expect((err as JsonRpcError).code).toBe(-32601);
    }

    // Bidirectional server request + notification
    const biRes = await client.request<{ clientAnswered: { decision: string } }>(
      "trigger_bidirectional",
    );
    expect(biRes.clientAnswered.decision).toBe("approved");
    expect(notifications).toEqual([{ method: "server/notify", params: { step: 1 } }]);
  });

  it("rejects in-flight requests with redacted stderr when child crashes", async () => {
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", () => {
        process.stderr.write("fatal: auth failed with Bearer top_secret_token_123 and sk-proj-abc1234567890xyz\\n");
        process.exit(2);
      });
    `;

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    const client = new JsonRpcClient({ child });
    let caught: Error | undefined;
    try {
      await client.request("hang_then_crash");
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBeDefined();
    expect(caught?.message).toContain("exited");
    expect(caught?.message).toContain("Bearer [REDACTED]");
    expect(caught?.message).toContain("[REDACTED]");
    expect(caught?.message).not.toContain("top_secret_token_123");
    expect(caught?.message).not.toContain("sk-proj-abc1234567890xyz");
  });

  it("redacts secrets in arbitrary log strings", () => {
    const raw =
      "Authorization: Bearer abc.def.ghi OPENAI_API_KEY=sk-1234567890abcdefghij BETTERMOST_RUNNER_TOKEN=my_token_val";
    const safe = redactSecrets(raw);
    expect(safe).not.toContain("abc.def.ghi");
    expect(safe).not.toContain("sk-1234567890abcdefghij");
    expect(safe).not.toContain("my_token_val");
  });

  it("terminates transport and rejects pending requests when an NDJSON line exceeds maxLineBytes", async () => {
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", () => {
        process.stdout.write("x".repeat(4096) + "\\n");
      });
    `;

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    let exitedError: Error | undefined;
    const client = new JsonRpcClient({
      child,
      maxLineBytes: 512,
      onExit: (err) => {
        exitedError = err;
      },
    });

    await expect(client.request("flood")).rejects.toThrow(/maxLineBytes/i);
    expect(client.isTerminated()).toBe(true);
    expect(exitedError?.message).toMatch(/maxLineBytes/i);
  });

  it("marks client terminated and rejects pending requests when child closes stdout without exiting", async () => {
    const script = `
      const fs = require("node:fs");
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", () => {
        fs.closeSync(1); // Close stdout fd while process stays alive!
      });
      setInterval(() => {}, 1000);
    `;

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    let exitedError: Error | undefined;
    const client = new JsonRpcClient({
      child,
      onExit: (err) => {
        exitedError = err;
      },
    });

    await expect(client.request("eof_without_exit")).rejects.toThrow(/stdout|closed/i);
    expect(client.isTerminated()).toBe(true);
    expect(exitedError).toBeDefined();
  });

  it("keeps pending requests alive across stray stdout lines and resets counter on valid JSON-RPC frames", async () => {
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "noisy_ok") {
          for (let i = 0; i < 60; i++) {
            process.stdout.write("warning: codex shim update available\\n");
          }
          process.stdout.write(JSON.stringify({ unexpected: true }) + "\\n");
          process.stdout.write("42\\n");
          process.stdout.write(JSON.stringify({ method: "server/heartbeat", params: {} }) + "\\n");
          // Valid notification above must reset consecutive stray counter so another 60 stray lines succeed
          for (let i = 0; i < 60; i++) {
            process.stdout.write("stray after reset\\n");
          }
          process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
        }
      });
    `;

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    const warnings: string[] = [];
    const client = new JsonRpcClient({
      child,
      log: (level, message) => {
        if (level === "warn") warnings.push(message);
      },
    });

    const res = await client.request<{ ok: boolean }>("noisy_ok");
    expect(res).toEqual({ ok: true });
    expect(client.isTerminated()).toBe(false);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("terminates transport cleanly when consecutive non-JSON stdout lines exceed MAX_CONSECUTIVE_STRAY_LINES", async () => {
    const count = MAX_CONSECUTIVE_STRAY_LINES + 1;
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", () => {
        process.stdout.write("not json\\n".repeat(${count}));
      });
    `;

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    let exitedError: Error | undefined;
    const client = new JsonRpcClient({
      child,
      onExit: (err) => {
        exitedError = err;
      },
    });

    await expect(client.request("flood_stray")).rejects.toThrow(/maxConsecutiveStrayLines/i);
    expect(client.isTerminated()).toBe(true);
    expect(exitedError?.message).toMatch(/maxConsecutiveStrayLines/i);
  });

  it("terminates transport cleanly when consecutive unroutable JSON objects exceed MAX_CONSECUTIVE_STRAY_LINES", async () => {
    const count = MAX_CONSECUTIVE_STRAY_LINES + 1;
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", () => {
        process.stdout.write((JSON.stringify({ unexpected: true }) + "\\n").repeat(${count}));
      });
    `;

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    let exitedError: Error | undefined;
    const client = new JsonRpcClient({
      child,
      onExit: (err) => {
        exitedError = err;
      },
    });

    await expect(client.request("flood_unroutable")).rejects.toThrow(/maxConsecutiveStrayLines/i);
    expect(client.isTerminated()).toBe(true);
    expect(exitedError?.message).toMatch(/unroutable_message/i);
  });
});
