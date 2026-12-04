import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AttachmentError,
  cleanupRunAttachments,
  formatAttachedFilesPromptBlock,
  materializeTurnAttachments,
  sanitizeAttachmentFilename,
} from "../src/core/attachments.js";

async function startTestServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}/api/v4`,
  };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
}

describe("materializeTurnAttachments", () => {
  let tmpWorkspace: string;
  const servers: http.Server[] = [];

  beforeEach(async () => {
    tmpWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "bm-attach-test-"));
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await closeServer(s);
    }
    await fs.rm(tmpWorkspace, { recursive: true, force: true });
  });

  it("downloads attachments with scoped_run_token into validated workspace stateDir and sanitizes traversal names", async () => {
    let seenAuth = "";
    let seenPath = "";
    const { server, baseUrl } = await startTestServer((req, res) => {
      seenAuth = req.headers.authorization ?? "";
      seenPath = req.url ?? "";
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("hello from bettermost attachment");
    });
    servers.push(server);

    const stateDir = path.join(tmpWorkspace, ".bettermost-runner");
    const token = "bmrt_eyJydW5faWQiOiJydW4xIn0.signature1234567890";

    const result = await materializeTurnAttachments({
      runId: "run_123",
      threadId: "thread_1",
      attachments: [
        {
          id: "file_abc",
          name: "../../../etc/passwd\x00.txt",
          mime_type: "text/plain",
          size: 32,
        },
      ],
      scopedRunToken: token,
      apiBaseUrl: baseUrl,
      workspaceRoot: tmpWorkspace,
      stateDir,
    });

    expect(seenAuth).toBe(`Bearer ${token}`);
    expect(seenPath).toBe("/api/v4/harness/runs/run_123/attachments/file_abc");
    expect(result.files).toHaveLength(1);

    const file = result.files[0]!;
    expect(file.fileId).toBe("file_abc");
    expect(file.size).toBe(32);
    expect(file.localPath.startsWith(await fs.realpath(tmpWorkspace))).toBe(true);
    expect(path.basename(file.localPath)).not.toContain("..");
    expect(path.basename(file.localPath)).not.toContain("/");
    expect(await fs.readFile(file.localPath, "utf8")).toBe("hello from bettermost attachment");

    const promptBlock = formatAttachedFilesPromptBlock(result.files);
    expect(promptBlock).toContain("<attached_files>");
    expect(promptBlock).toContain(file.localPath);
    expect(promptBlock).not.toContain(token);
    expect(promptBlock).not.toContain("bmrt_");

    await cleanupRunAttachments(result.runDir);
    await expect(fs.stat(file.localPath)).rejects.toThrow();
  });

  it("refuses plaintext http:// for non-loopback hosts unless allowInsecureHttp is true", async () => {
    await expect(
      materializeTurnAttachments({
        runId: "run_1",
        threadId: "thread_1",
        attachments: [{ id: "f1", name: "a.txt" }],
        scopedRunToken: "bmrt_payload.signature1234567890",
        apiBaseUrl: "http://chat.example.com/api/v4",
        workspaceRoot: tmpWorkspace,
      }),
    ).rejects.toThrow(AttachmentError);
  });

  it("refuses HTTP 302 redirects so scoped_run_token cannot leak", async () => {
    const { server, baseUrl } = await startTestServer((_req, res) => {
      res.writeHead(302, { Location: "https://evil.example.com/steal" });
      res.end();
    });
    servers.push(server);

    await expect(
      materializeTurnAttachments({
        runId: "run_redirect",
        threadId: "thread_1",
        attachments: [{ id: "f1", name: "doc.pdf" }],
        scopedRunToken: "bmrt_payload.signature1234567890",
        apiBaseUrl: baseUrl,
        workspaceRoot: tmpWorkspace,
      }),
    ).rejects.toThrow(AttachmentError);
  });

  it("enforces per-file and per-turn size limits and cleans up partial files", async () => {
    const { server, baseUrl } = await startTestServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.alloc(2048, 0x41));
    });
    servers.push(server);

    await expect(
      materializeTurnAttachments({
        runId: "run_oversized",
        threadId: "thread_1",
        attachments: [{ id: "f1", name: "big.bin" }],
        scopedRunToken: "bmrt_payload.signature1234567890",
        apiBaseUrl: baseUrl,
        workspaceRoot: tmpWorkspace,
        maxFileBytes: 512,
      }),
    ).rejects.toThrow(AttachmentError);

    const expectedDir = path.join(tmpWorkspace, ".bettermost-runner", "attachments", "run_oversized");
    await expect(fs.stat(expectedDir)).rejects.toThrow();
  });

  it("sanitizes path traversal and control characters in filenames", () => {
    expect(sanitizeAttachmentFilename("../../secret/file.txt", "f1")).toBe("file.txt");
    expect(sanitizeAttachmentFilename("..\\..\\win\\evil.exe", "f1")).toBe("evil.exe");
    expect(sanitizeAttachmentFilename("...", "f1")).toBe("file-f1");
    expect(sanitizeAttachmentFilename("hello\x00\nworld.md", "f1")).toBe("helloworld.md");
  });
});
