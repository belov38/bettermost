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
});
