import * as http from "node:http";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ProcessLedger } from "../src/core/processLedger.js";
import { toWireCapabilities } from "../src/core/driver.js";
import { ANTIGRAVITY_DRIVER_CAPABILITIES } from "../src/drivers/antigravity/antigravityDriver.js";
import {
  OPENCODE_COMPACTED_FROM,
  openCodeAutoCompactThreshold,
  openCodeCompactionCutIndex,
  openCodeCopySummary,
  openCodeForkContent,
  openCodeSnapshot,
  renderOpenCodeCompactionTail,
  type OpenCodeMessageWithParts,
} from "../src/drivers/opencode/opencodePreparedCompaction.js";
import {
  OPENCODE_DRIVER_CAPABILITIES,
  OpenCodeDriver,
} from "../src/drivers/opencode/opencodeDriver.js";

describe("OpenCode 1.x compaction helpers", () => {
  it("computes native OpenCode 1.x auto-compact threshold", () => {
    expect(
      openCodeAutoCompactThreshold({
        limit: { context: 200_000, output: 16_000 },
      }),
    ).toBe(184_000);
    expect(
      openCodeAutoCompactThreshold({
        limit: { context: 200_000, input: 150_000, output: 16_000 },
      }),
    ).toBe(134_000);
    expect(
      openCodeAutoCompactThreshold({
        limit: { context: 200_000, input: 150_000, output: 16_000 },
        compaction: { reserved: 10_000 },
      }),
    ).toBe(140_000);
    expect(
      openCodeAutoCompactThreshold({
        limit: { context: 200_000, output: 16_000 },
        compaction: { auto: false },
      }),
    ).toBeUndefined();
  });

  it("finds cut index, compares fork content, verifies summary, and renders tail", () => {
    const messages: OpenCodeMessageWithParts[] = [
      { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ id: "p1", type: "text", text: "Hello" }] },
      {
        info: { id: "a1", role: "assistant", parentID: "u1", time: { created: 2, completed: 3 } },
        parts: [{ id: "p2", type: "text", text: "Hi there" }],
      },
      {
        info: { id: "a2", role: "assistant", parentID: "u1", time: { created: 4 } },
        parts: [{ id: "p3", type: "text", text: "Still streaming..." }],
      },
    ];

    expect(openCodeCompactionCutIndex(messages)).toBe(1);

    const prefix = messages.slice(0, 2);
    const forkedPrefix: OpenCodeMessageWithParts[] = [
      { info: { id: "fu1", sessionID: "fork-1", role: "user", time: { created: 1 } }, parts: [{ id: "fp1", type: "text", text: "Hello" }] },
      {
        info: { id: "fa1", sessionID: "fork-1", role: "assistant", parentID: "fu1", time: { created: 2, completed: 3 } },
        parts: [{ id: "fp2", type: "text", text: "Hi there" }],
      },
    ];
    expect(openCodeForkContent(forkedPrefix)).toBe(openCodeForkContent(prefix));

    const compactedFork: OpenCodeMessageWithParts[] = [
      ...forkedPrefix,
      {
        info: { id: "req-1", sessionID: "fork-1", role: "user", time: { created: 10 } },
        parts: [{ id: "cp-1", type: "compaction", auto: false }],
      },
      {
        info: {
          id: "sum-1",
          sessionID: "fork-1",
          role: "assistant",
          parentID: "req-1",
          summary: true,
          finish: "stop",
          time: { created: 11, completed: 12 },
          tokens: { output: 1_200 },
        },
        parts: [{ id: "sp-1", type: "text", text: "Condensed summary" }],
      },
    ];
    expect(openCodeCopySummary(compactedFork, 1)?.id).toBe("sum-1");

    const rendered = renderOpenCodeCompactionTail([
      { info: { id: "u2", role: "user" }, parts: [{ type: "text", text: "Run tests" }] },
      {
        info: { id: "a3", role: "assistant", time: { completed: 20 } },
        parts: [
          {
            type: "tool",
            tool: "bash",
            state: { status: "completed", input: { cmd: "npm test" }, output: "all green" },
          },
          { type: "text", text: "All tests passed." },
        ],
      },
    ]);
    expect(rendered).toContain("User: Run tests");
    expect(rendered).toContain("Assistant called bash");
    expect(rendered).toContain("bash returned: all green");
    expect(rendered).toContain("Assistant: All tests passed.");
  });
});

describe("OpenCodeDriver 1.x background compaction & Antigravity unsupported check", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("explicitly marks Antigravity as unsupported for background compaction", () => {
    expect(ANTIGRAVITY_DRIVER_CAPABILITIES.supportsBackgroundCompaction).toBe(false);
    expect(toWireCapabilities(ANTIGRAVITY_DRIVER_CAPABILITIES).supports_background_compaction).toBe(
      false,
    );
    expect(OPENCODE_DRIVER_CAPABILITIES.supportsBackgroundCompaction).toBe(true);
  });

  it("forks, summarizes, appends synthetic tail, adopts fork, and discards unused forks on OpenCode 1.x", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-opencode-bg-"));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    type SessionRecord = {
      id: string;
      directory: string;
      revert?: unknown;
      children: Array<{ id: string }>;
      messages: OpenCodeMessageWithParts[];
    };

    const sessions = new Map<string, SessionRecord>();
    const sourceId = "oc-src-1";
    sessions.set(sourceId, {
      id: sourceId,
      directory: tmp,
      children: [],
      messages: [
        {
          info: {
            id: "m1",
            sessionID: sourceId,
            role: "user",
            agent: "build",
            model: { providerID: "openai", modelID: "gpt-5" },
            time: { created: 1 },
          },
          parts: [{ id: "p1", type: "text", text: "Initial task" }],
        },
        {
          info: {
            id: "m2",
            sessionID: sourceId,
            role: "assistant",
            parentID: "m1",
            time: { created: 2, completed: 3 },
          },
          parts: [{ id: "p2", type: "text", text: "Initial reply" }],
        },
      ],
    });

    let forkSeq = 0;
    const deletedIds: string[] = [];
    const promptBodies: Array<Record<string, unknown>> = [];

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      const sendJson = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (pathname === "/api/info") {
        res.writeHead(404);
        res.end("not v2");
        return;
      }
      if (pathname === "/global/health") {
        sendJson(200, { healthy: true, version: "1.4.0" });
        return;
      }
      if (pathname === "/config") {
        sendJson(200, { compaction: { auto: true } });
        return;
      }
      if (pathname === "/provider") {
        sendJson(200, {
          connected: ["openai"],
          all: [
            {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5": {
                  id: "gpt-5",
                  name: "GPT-5",
                  limit: { context: 120_000, output: 20_000 },
                },
              },
            },
          ],
        });
        return;
      }

      const forkMatch = /^\/session\/([^/]+)\/fork$/.exec(pathname);
      if (req.method === "POST" && forkMatch) {
        const src = sessions.get(decodeURIComponent(forkMatch[1]!));
        if (!src) {
          sendJson(404, { error: "not found" });
          return;
        }
        const forkId = `oc-fork-${++forkSeq}`;
        const stopId = typeof body.messageID === "string" ? body.messageID : undefined;
        const stopIdx = stopId ? src.messages.findIndex((m) => m.info.id === stopId) : -1;
        const slice = stopIdx >= 0 ? src.messages.slice(0, stopIdx) : src.messages;
        const idMap = new Map<string, string>();
        const copied: OpenCodeMessageWithParts[] = slice.map((m, i) => {
          const newId = `${forkId}-m${i + 1}`;
          idMap.set(m.info.id, newId);
          return {
            info: {
              ...m.info,
              id: newId,
              sessionID: forkId,
              ...(m.info.parentID ? { parentID: idMap.get(m.info.parentID) ?? m.info.parentID } : {}),
            },
            parts: m.parts.map((p, pi) => ({
              ...p,
              id: `${forkId}-p${i + 1}-${pi + 1}`,
              sessionID: forkId,
              messageID: newId,
            })),
          };
        });
        sessions.set(forkId, { id: forkId, directory: tmp, children: [], messages: copied });
        sendJson(200, { id: forkId, directory: tmp });
        return;
      }

      const sumMatch = /^\/session\/([^/]+)\/summarize$/.exec(pathname);
      if (req.method === "POST" && sumMatch) {
        const sess = sessions.get(decodeURIComponent(sumMatch[1]!));
        if (!sess) {
          sendJson(404, { error: "not found" });
          return;
        }
        const reqId = `${sess.id}-compact-req`;
        sess.messages.push(
          {
            info: { id: reqId, sessionID: sess.id, role: "user", time: { created: 10 } },
            parts: [{ id: `${reqId}-p`, type: "compaction", auto: false }],
          },
          {
            info: {
              id: `${sess.id}-compact-sum`,
              sessionID: sess.id,
              role: "assistant",
              parentID: reqId,
              summary: true,
              finish: "stop",
              time: { created: 11, completed: 12 },
              tokens: { output: 2_000 },
            },
            parts: [{ id: `${sess.id}-compact-sum-p`, type: "text", text: "Compacted history" }],
          },
        );
        sendJson(200, { ok: true });
        return;
      }

      const msgMatch = /^\/session\/([^/]+)\/message$/.exec(pathname);
      if (msgMatch) {
        const sess = sessions.get(decodeURIComponent(msgMatch[1]!));
        if (!sess) {
          sendJson(404, { error: "not found" });
          return;
        }
        if (req.method === "GET") {
          sendJson(200, sess.messages);
          return;
        }
        if (req.method === "POST") {
          promptBodies.push(body);
          const msgId = String(body.messageID ?? "msg-tail");
          sess.messages.push({
            info: { id: msgId, sessionID: sess.id, role: "user", time: { created: 20 } },
            parts: Array.isArray(body.parts) ? (body.parts as OpenCodeMessageWithParts["parts"]) : [],
          });
          sendJson(200, { id: msgId });
          return;
        }
      }

      const childMatch = /^\/session\/([^/]+)\/children$/.exec(pathname);
      if (req.method === "GET" && childMatch) {
        const sess = sessions.get(decodeURIComponent(childMatch[1]!));
        sendJson(200, sess?.children ?? []);
        return;
      }

      const sessMatch = /^\/session\/([^/]+)$/.exec(pathname);
      if (sessMatch) {
        const sid = decodeURIComponent(sessMatch[1]!);
        const sess = sessions.get(sid);
        if (!sess) {
          sendJson(404, { error: "not found" });
          return;
        }
        if (req.method === "GET") {
          sendJson(200, {
            id: sess.id,
            directory: sess.directory,
            ...(sess.revert !== undefined ? { revert: sess.revert } : {}),
          });
          return;
        }
        if (req.method === "DELETE") {
          deletedIds.push(sid);
          sessions.delete(sid);
          sendJson(200, { ok: true });
          return;
        }
      }

      sendJson(404, { error: `Unhandled ${req.method} ${pathname}` });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const ledger = await ProcessLedger.create({ stateDir: path.join(tmp, "state") });
    const driver = new OpenCodeDriver({
      workspaceRoot: tmp,
      processLedger: ledger,
      serverUrl: baseUrl,
      backgroundCompactionEnabled: true,
    });
    cleanups.push(() => driver.shutdown());

    await driver.ensureSession();

    const threshold = await driver.getCompactionThreshold({
      threadId: "t1",
      nativeThreadId: sourceId,
      model: "openai/gpt-5",
      cwd: tmp,
    });
    expect(threshold).toBe(100_000);

    const prepared = await driver.prepareBackgroundCompaction({
      threadId: "t1",
      sourceNativeThreadId: sourceId,
      model: "openai/gpt-5",
      cwd: tmp,
    });
    expect(prepared).toBeDefined();
    expect(prepared!.nativeThreadId).toBe("oc-fork-1");
    expect(prepared!.afterTokenCount).toBe(2_000);
    expect(prepared!.cutPoint).toBe(openCodeSnapshot(sessions.get(sourceId)!.messages));

    // Append another turn on the source session after the cut!
    sessions.get(sourceId)!.messages.push(
      {
        info: {
          id: "m3",
          sessionID: sourceId,
          role: "user",
          agent: "build",
          model: { providerID: "openai", modelID: "gpt-5" },
          time: { created: 15 },
        },
        parts: [{ id: "p3", type: "text", text: "Follow-up after cut" }],
      },
      {
        info: {
          id: "m4",
          sessionID: sourceId,
          role: "assistant",
          parentID: "m3",
          time: { created: 16, completed: 17 },
        },
        parts: [{ id: "p4", type: "text", text: "Follow-up answer" }],
      },
    );

    const applied = await driver.applyPreparedCompaction({
      threadId: "t1",
      sourceNativeThreadId: sourceId,
      prepared: prepared!,
      model: "openai/gpt-5",
      cwd: tmp,
    });
    expect(applied).toEqual({ nativeThreadId: "oc-fork-1" });
    expect(promptBodies).toHaveLength(1);
    expect(promptBodies[0]?.noReply).toBe(true);
    const tailPart = (promptBodies[0]?.parts as Array<Record<string, unknown>>)[0]!;
    expect(tailPart.synthetic).toBe(true);
    expect(String(tailPart.text)).toContain("Follow-up after cut");
    expect(String(tailPart.text)).toContain("Follow-up answer");
    expect((tailPart.metadata as Record<string, unknown>)[OPENCODE_COMPACTED_FROM]).toMatchObject({
      id: sourceId,
      count: 4,
    });

    // Prepare a second fork and verify discardPreparedCompaction deletes it cleanly.
    const prepared2 = await driver.prepareBackgroundCompaction({
      threadId: "t1",
      sourceNativeThreadId: sourceId,
      model: "openai/gpt-5",
      cwd: tmp,
    });
    expect(prepared2?.nativeThreadId).toBe("oc-fork-2");
    await driver.discardPreparedCompaction(prepared2!);
    expect(deletedIds).toContain("oc-fork-2");
  });

  it("refuses background compaction when OpenCode server config enables auto-share", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-oc-autoshare-"));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));
    let forkCalls = 0;

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const sendJson = (status: number, value: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (parsed.pathname === "/api/info") {
        res.writeHead(404);
        res.end("not v2");
        return;
      }
      if (parsed.pathname === "/global/health") {
        sendJson(200, { healthy: true, version: "1.4.0" });
        return;
      }
      if (parsed.pathname === "/config") {
        sendJson(200, { share: "auto", compaction: { auto: true } });
        return;
      }
      if (/^\/session\/[^/]+\/fork$/.test(parsed.pathname)) {
        forkCalls += 1;
      }
      sendJson(404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address() as { port: number };

    const ledger = await ProcessLedger.create({ stateDir: path.join(tmp, "state") });
    const driver = new OpenCodeDriver({
      workspaceRoot: tmp,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${addr.port}`,
      backgroundCompactionEnabled: true,
    });
    cleanups.push(() => driver.shutdown());
    await driver.ensureSession();

    const prepared = await driver.prepareBackgroundCompaction({
      threadId: "t1",
      sourceNativeThreadId: "oc-src-private",
      model: "openai/gpt-5",
      cwd: tmp,
    });
    expect(prepared).toBeNull();
    expect(forkCalls).toBe(0);
  });

  it("uses server-issued ascending IDs for synthetic tails so consecutive OpenCode v1.4.0 forks succeed, and scopes metadata by cwd", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-oc-multi-"));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));
    const dirA = path.join(tmp, "dirA");
    const dirB = path.join(tmp, "dirB");
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });

    let idCounter = 0;
    const nextMsgId = () => `msg_0${String(++idCounter).padStart(10, "0")}`;
    let forkSeq = 0;
    const promptBodies: Array<Record<string, unknown>> = [];
    const sessions = new Map<
      string,
      { id: string; directory: string; messages: OpenCodeMessageWithParts[] }
    >();

    const sourceId = "oc-src-multi";
    const m1 = nextMsgId();
    const m2 = nextMsgId();
    sessions.set(sourceId, {
      id: sourceId,
      directory: dirA,
      messages: [
        {
          info: {
            id: m1,
            sessionID: sourceId,
            role: "user",
            agent: "build",
            model: { providerID: "openai", modelID: "gpt-5" },
            time: { created: 1 },
          },
          parts: [{ id: "p1", type: "text", text: "Turn 1" }],
        },
        {
          info: {
            id: m2,
            sessionID: sourceId,
            role: "assistant",
            parentID: m1,
            time: { created: 2, completed: 3 },
          },
          parts: [{ id: "p2", type: "text", text: "Reply 1" }],
        },
      ],
    });

    const server = http.createServer(async (req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const reqDir =
        parsed.searchParams.get("directory") ??
        (typeof req.headers["x-opencode-directory"] === "string"
          ? decodeURIComponent(req.headers["x-opencode-directory"])
          : dirA);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const sendJson = (status: number, value: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };

      if (parsed.pathname === "/api/info") {
        res.writeHead(404);
        res.end("not v2");
        return;
      }
      if (parsed.pathname === "/global/health") {
        sendJson(200, { healthy: true, version: "1.4.0" });
        return;
      }
      if (parsed.pathname === "/config") {
        // Different compaction reserved budgets per directory!
        sendJson(200, {
          share: "manual",
          compaction: { auto: true, reserved: reqDir === dirB ? 36_000 : 20_000 },
        });
        return;
      }
      if (parsed.pathname === "/provider") {
        sendJson(200, {
          connected: ["openai"],
          all: [
            {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5": {
                  id: "gpt-5",
                  name: "GPT-5",
                  limit: {
                    context: reqDir === dirB ? 120_000 : 200_000,
                    input: reqDir === dirB ? 120_000 : 200_000,
                    output: 16_000,
                  },
                },
              },
            },
          ],
        });
        return;
      }
      const forkMatch = /^\/session\/([^/]+)\/fork$/.exec(parsed.pathname);
      if (req.method === "POST" && forkMatch) {
        const src = sessions.get(decodeURIComponent(forkMatch[1]!));
        if (!src) {
          sendJson(404, { error: "not found" });
          return;
        }
        const forkId = `oc-fork-${++forkSeq}`;
        const stopId = typeof body.messageID === "string" ? body.messageID : undefined;
        // Emulate real OpenCode v1.4.0 lexicographical `msg.id >= stopId` cut check!
        const slice: OpenCodeMessageWithParts[] = [];
        for (const m of src.messages) {
          if (stopId && m.info.id >= stopId) {
            break;
          }
          slice.push(m);
        }
        const idMap = new Map<string, string>();
        const copied = slice.map((m, i) => {
          const newId = nextMsgId();
          idMap.set(m.info.id, newId);
          return {
            info: {
              ...m.info,
              id: newId,
              sessionID: forkId,
              ...(m.info.parentID ? { parentID: idMap.get(m.info.parentID) ?? m.info.parentID } : {}),
            },
            parts: m.parts.map((p, pi) => ({
              ...p,
              id: `${forkId}-p${i + 1}-${pi + 1}`,
              sessionID: forkId,
              messageID: newId,
            })),
          };
        });
        sessions.set(forkId, { id: forkId, directory: reqDir, messages: copied });
        sendJson(200, { id: forkId, directory: reqDir });
        return;
      }
      const sumMatch = /^\/session\/([^/]+)\/summarize$/.exec(parsed.pathname);
      if (req.method === "POST" && sumMatch) {
        const sess = sessions.get(decodeURIComponent(sumMatch[1]!))!;
        const reqId = nextMsgId();
        const sumId = nextMsgId();
        sess.messages.push(
          {
            info: { id: reqId, sessionID: sess.id, role: "user", time: { created: 10 } },
            parts: [{ id: `${reqId}-p`, type: "compaction", auto: false }],
          },
          {
            info: {
              id: sumId,
              sessionID: sess.id,
              role: "assistant",
              parentID: reqId,
              summary: true,
              finish: "stop",
              time: { created: 11, completed: 12 },
              tokens: { input: 5_000, output: 1_500 },
            },
            parts: [{ id: `${sumId}-p`, type: "text", text: "Summary" }],
          },
        );
        sendJson(200, { ok: true });
        return;
      }
      const msgMatch = /^\/session\/([^/]+)\/message$/.exec(parsed.pathname);
      if (msgMatch) {
        const sess = sessions.get(decodeURIComponent(msgMatch[1]!))!;
        if (req.method === "GET") {
          sendJson(200, sess.messages);
          return;
        }
        if (req.method === "POST") {
          promptBodies.push(body);
          const msgId =
            typeof body.messageID === "string" && body.messageID ? body.messageID : nextMsgId();
          const created: OpenCodeMessageWithParts = {
            info: { id: msgId, sessionID: sess.id, role: "user", time: { created: 20 } },
            parts: Array.isArray(body.parts) ? (body.parts as OpenCodeMessageWithParts["parts"]) : [],
          };
          sess.messages.push(created);
          sendJson(200, created);
          return;
        }
      }
      const childMatch = /^\/session\/([^/]+)\/children$/.exec(parsed.pathname);
      if (req.method === "GET" && childMatch) {
        sendJson(200, []);
        return;
      }
      const sessMatch = /^\/session\/([^/]+)$/.exec(parsed.pathname);
      if (req.method === "GET" && sessMatch) {
        const sess = sessions.get(decodeURIComponent(sessMatch[1]!));
        sendJson(sess ? 200 : 404, sess ? { id: sess.id, directory: sess.directory } : { error: "not found" });
        return;
      }
      sendJson(404, { error: "unhandled" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address() as { port: number };

    const ledger = await ProcessLedger.create({ stateDir: path.join(tmp, "state") });
    const driver = new OpenCodeDriver({
      workspaceRoot: tmp,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${addr.port}`,
      backgroundCompactionEnabled: true,
    });
    cleanups.push(() => driver.shutdown());
    await driver.ensureSession();

    // Finding 6: distinct thresholds per directory for the same model!
    const thresholdA = await driver.getCompactionThreshold({
      threadId: "tA",
      nativeThreadId: sourceId,
      model: "openai/gpt-5",
      cwd: dirA,
    });
    const thresholdB = await driver.getCompactionThreshold({
      threadId: "tB",
      nativeThreadId: sourceId,
      model: "openai/gpt-5",
      cwd: dirB,
    });
    expect(thresholdA).toBe(180_000);
    expect(thresholdB).toBe(84_000);

    // Finding 5: First compaction + apply omits messageID and receives server ascending ID.
    const prepared1 = await driver.prepareBackgroundCompaction({
      threadId: "tA",
      sourceNativeThreadId: sourceId,
      model: "openai/gpt-5",
      cwd: dirA,
    });
    expect(prepared1?.nativeThreadId).toBe("oc-fork-1");
    const applied1 = await driver.applyPreparedCompaction({
      threadId: "tA",
      sourceNativeThreadId: sourceId,
      prepared: prepared1!,
      model: "openai/gpt-5",
      cwd: dirA,
    });
    expect(applied1).toEqual({ nativeThreadId: "oc-fork-1" });
    expect(promptBodies[0]?.messageID).toBeUndefined();

    // Add a subsequent completed turn + in-progress assistant message on oc-fork-1
    const fork1 = sessions.get("oc-fork-1")!;
    const uNext = nextMsgId();
    const aNext = nextMsgId();
    const aPending = nextMsgId();
    fork1.messages.push(
      {
        info: {
          id: uNext,
          sessionID: "oc-fork-1",
          role: "user",
          model: { providerID: "openai", modelID: "gpt-5" },
          time: { created: 30 },
        },
        parts: [{ id: "pu-next", type: "text", text: "Post-compaction turn" }],
      },
      {
        info: {
          id: aNext,
          sessionID: "oc-fork-1",
          role: "assistant",
          parentID: uNext,
          time: { created: 31, completed: 32 },
        },
        parts: [{ id: "pa-next", type: "text", text: "Post-compaction answer" }],
      },
      {
        info: {
          id: aPending,
          sessionID: "oc-fork-1",
          role: "assistant",
          parentID: uNext,
          time: { created: 33 },
        },
        parts: [],
      },
    );

    // Second compaction forks oc-fork-1 with exclusive boundary aPending; because the synthetic
    // tail received a native ascending ID < aPending, the second fork includes the full prefix!
    const prepared2 = await driver.prepareBackgroundCompaction({
      threadId: "tA",
      sourceNativeThreadId: "oc-fork-1",
      model: "openai/gpt-5",
      cwd: dirA,
    });
    expect(prepared2?.nativeThreadId).toBe("oc-fork-2");
  });

  it("does not delay active-turn abort during shutdown when fork cleanup stalls", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-oc-shutdown-race-"));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    let abortObservedAt: number | undefined;
    let shutdownStartedAt = 0;

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const sendJson = (status: number, value: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (parsed.pathname === "/api/info") {
        res.writeHead(404);
        res.end("not v2");
        return;
      }
      if (parsed.pathname === "/global/health") {
        sendJson(200, { healthy: true, version: "1.4.0" });
        return;
      }
      // Stall any request touching the compaction fork!
      if (parsed.pathname.includes("oc-stalled-fork")) {
        // Intentionally never respond until aborted by the 2s deadline
        return;
      }
      if (req.method === "POST" && parsed.pathname === "/session/oc-active-sess/abort") {
        abortObservedAt = Date.now();
        sendJson(200, { ok: true });
        return;
      }
      sendJson(404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address() as { port: number };

    const ledger = await ProcessLedger.create({ stateDir: path.join(tmp, "state") });
    const driver = new OpenCodeDriver({
      workspaceRoot: tmp,
      processLedger: ledger,
      serverUrl: `http://127.0.0.1:${addr.port}`,
      backgroundCompactionEnabled: true,
    });
    cleanups.push(() => driver.shutdown());
    await driver.ensureSession();

    // Seed an owned compaction fork (stalled on server) and an active turn on another session
    const internal = driver as unknown as {
      ownedCopies: Map<string, { cwd: string; state: "ready"; snapshot: string }>;
      activeTurnsByRunId: Map<string, Record<string, unknown>>;
    };
    internal.ownedCopies.set("oc-stalled-fork", {
      cwd: tmp,
      state: "ready",
      snapshot: "snap",
    });
    internal.activeTurnsByRunId.set("run-active-1", {
      runId: "run-active-1",
      threadId: "thread-active",
      cwd: tmp,
      nativeThreadId: "oc-active-sess",
      settled: false,
      interruptRequested: false,
    });

    shutdownStartedAt = Date.now();
    await driver.shutdown();
    const totalShutdownMs = Date.now() - shutdownStartedAt;

    expect(abortObservedAt).toBeDefined();
    // Active turn abort must happen immediately (well under the 2s fork-cleanup deadline)!
    expect(abortObservedAt! - shutdownStartedAt).toBeLessThan(1_000);
    // Overall shutdown must be bounded by the 2s cleanup deadline (nowhere near 30s default timeout)
    expect(totalShutdownMs).toBeLessThan(5_000);
    server.closeAllConnections?.();
  });
});
