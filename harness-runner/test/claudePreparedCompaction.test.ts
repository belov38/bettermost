import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CLAUDE_COMPACTION_TITLE,
  claudeCompactionCutPoint,
  claudePreparedCompactionTail,
  detachClaudeCompactionTasks,
  isUnusedClaudeCompaction,
} from "../src/drivers/claude/claudePreparedCompaction.js";
import {
  CLAUDE_DRIVER_CAPABILITIES,
  ClaudeDriver,
  resolveClaudeSdkModuleUrl,
  type ClaudeQueryHandle,
  type ClaudeQueryInvocation,
} from "../src/drivers/claude/claudeDriver.js";

function jsonl(entries: ReadonlyArray<Record<string, unknown>>): string {
  return `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

describe("claudePreparedCompaction transcript helpers", () => {
  it("finds the newest completed cut point and skips open tool calls", () => {
    const transcript = jsonl([
      {
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: "src-1",
        message: { role: "user", content: "Hello" },
      },
      {
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId: "src-1",
        message: {
          id: "msg-1",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Hi!" }],
        },
      },
      {
        type: "assistant",
        uuid: "a2",
        parentUuid: "a1",
        sessionId: "src-1",
        message: {
          id: "msg-2",
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "ls" } }],
        },
      },
    ]);

    expect(claudeCompactionCutPoint(transcript)).toBe("a1");

    const withResult =
      transcript +
      jsonl([
        {
          type: "user",
          uuid: "u2",
          parentUuid: "a2",
          sessionId: "src-1",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }],
          },
        },
      ]);
    expect(claudeCompactionCutPoint(withResult)).toBe("u2");
  });

  it("detaches inherited backgroundTaskId entries from source session copies only", () => {
    const copy = jsonl([
      {
        type: "custom-title",
        customTitle: CLAUDE_COMPACTION_TITLE,
      },
      {
        type: "user",
        uuid: "f-u1",
        parentUuid: null,
        sessionId: "copy-1",
        forkedFrom: { sessionId: "src-1", messageUuid: "u1" },
        toolUseResult: { backgroundTaskId: "bg-task-123", status: "running" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "started" }] },
      },
    ]);

    const detached = detachClaudeCompactionTasks(copy, "src-1");
    expect(detached).toBeDefined();
    expect(detached).not.toContain("backgroundTaskId");
    expect(detached).toContain('"status":"running"');
  });

  it("verifies unused compaction forks and rejects real user/assistant work", () => {
    const valid = jsonl([
      { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE },
      {
        type: "user",
        uuid: "f-u1",
        parentUuid: null,
        sessionId: "copy-1",
        forkedFrom: { sessionId: "src-1", messageUuid: "u1" },
        message: { role: "user", content: "Hi" },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "cb-1",
        parentUuid: null,
        logicalParentUuid: "f-u1",
        sessionId: "copy-1",
      },
      {
        type: "user",
        uuid: "sum-1",
        parentUuid: "cb-1",
        sessionId: "copy-1",
        isCompactSummary: true,
        message: { role: "user", content: "Summary of earlier work" },
      },
    ]);
    expect(isUnusedClaudeCompaction(valid)).toBe(true);

    const withRealAssistant =
      valid +
      jsonl([
        {
          type: "assistant",
          uuid: "a-real",
          parentUuid: "sum-1",
          sessionId: "copy-1",
          message: { role: "assistant", model: "claude-sonnet-4-6", stop_reason: "end_turn", content: [{ type: "text", text: "Real answer" }] },
        },
      ]);
    expect(isUnusedClaudeCompaction(withRealAssistant)).toBe(false);
  });

  it("re-chains tail entries added after cutPoint onto the compacted fork", () => {
    const source = jsonl([
      {
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: "src-1",
        message: { role: "user", content: "First" },
      },
      {
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId: "src-1",
        message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done 1" }] },
      },
      {
        type: "user",
        uuid: "u2",
        parentUuid: "a1",
        sessionId: "src-1",
        message: { role: "user", content: "Second" },
      },
      {
        type: "assistant",
        uuid: "a2",
        parentUuid: "u2",
        sessionId: "src-1",
        message: {
          id: "m2",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Done 2" }],
          usage: {
            input_tokens: 5,
            cache_creation_input_tokens: 1_000,
            cache_read_input_tokens: 180_000,
            output_tokens: 40,
            service_tier: "standard",
          },
        },
      },
    ]);

    const copy = jsonl([
      { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE },
      {
        type: "assistant",
        uuid: "f-a1",
        parentUuid: null,
        sessionId: "copy-1",
        forkedFrom: { sessionId: "src-1", messageUuid: "a1" },
        message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done 1" }] },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "cb-1",
        parentUuid: null,
        logicalParentUuid: "f-a1",
        sessionId: "copy-1",
      },
      {
        type: "user",
        uuid: "sum-1",
        parentUuid: "cb-1",
        sessionId: "copy-1",
        isCompactSummary: true,
        message: { role: "user", content: "Compacted summary" },
      },
    ]);

    let seq = 0;
    const tail = claudePreparedCompactionTail({
      source,
      copy,
      sourceSessionId: "src-1",
      copySessionId: "copy-1",
      cutPoint: "a1",
      newUuid: () => `new-uuid-${++seq}`,
    });

    expect(tail).toBeDefined();
    expect(tail!.lines).toHaveLength(2);
    const parsed0 = JSON.parse(tail!.lines[0]!) as Record<string, unknown>;
    const parsed1 = JSON.parse(tail!.lines[1]!) as Record<string, unknown>;
    expect(parsed0.uuid).toBe("new-uuid-1");
    expect(parsed0.parentUuid).toBe("sum-1");
    expect(parsed0.sessionId).toBe("copy-1");
    expect(parsed0.forkedFrom).toEqual({ sessionId: "src-1", messageUuid: "u2" });
    expect(parsed1.uuid).toBe("new-uuid-2");
    expect(parsed1.parentUuid).toBe("new-uuid-1");
    expect(parsed1.forkedFrom).toEqual({ sessionId: "src-1", messageUuid: "a2" });
    // The source's usage still counts what the summary replaced; resuming on it would compact
    // the copy again (T3 Code #62563).
    expect((parsed1.message as Record<string, unknown>).usage).toEqual({
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
      service_tier: "standard",
    });
    expect((parsed0.message as Record<string, unknown>).content).toBe("Second");
  });
});

describe("ClaudeDriver fork-and-compact end-to-end", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("forks at cutPoint, detaches background tasks, survives task_notification before /compact, appends tail on apply, and cleans up unused copies", async () => {
    expect(CLAUDE_DRIVER_CAPABILITIES.supportsBackgroundCompaction).toBe(true);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-claude-bg-"));
    tempDirs.push(tmp);
    const configDir = path.join(tmp, "claude");
    const projectDir = path.join(configDir, "projects", "test-proj");
    await fs.mkdir(projectDir, { recursive: true });

    const sourceId = "sess-source-1";
    const copyId = "sess-copy-1";
    const sourcePath = path.join(projectDir, `${sourceId}.jsonl`);
    const copyPath = path.join(projectDir, `${copyId}.jsonl`);

    await fs.writeFile(
      sourcePath,
      jsonl([
        {
          type: "user",
          uuid: "u1",
          parentUuid: null,
          sessionId: sourceId,
          toolUseResult: { backgroundTaskId: "bg-1", ok: true },
          message: { role: "user", content: "Start long work" },
        },
        {
          type: "assistant",
          uuid: "a1",
          parentUuid: "u1",
          sessionId: sourceId,
          message: {
            id: "m1",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Step 1 done" }],
          },
        },
      ]),
      "utf8",
    );

    let copyContentBeforeCompact = "";
    const forkCalls: Array<{ sessionId: string; upToMessageId?: string; title?: string }> = [];

    const fakeQueryFn = (invocation: ClaudeQueryInvocation): ClaudeQueryHandle => {
      const messages: Array<Record<string, unknown>> = [
        // Simulate inherited task notification turn settling BEFORE /compact runs (#55955)!
        { type: "system", subtype: "task_notification", session_id: copyId },
        { type: "result", subtype: "success", is_error: false, session_id: copyId },
        {
          type: "system",
          subtype: "compact_boundary",
          session_id: copyId,
          compact_metadata: { trigger: "manual", pre_tokens: 72_000, post_tokens: 9_500 },
        },
        { type: "result", subtype: "success", is_error: false, session_id: copyId },
      ];

      let closed = false;
      return {
        async interrupt() {},
        close() {
          closed = true;
        },
        async *[Symbol.asyncIterator]() {
          // Verify backgroundTaskId was detached from the fork BEFORE /compact query opened!
          copyContentBeforeCompact = await fs.readFile(copyPath, "utf8");
          // Simulate CLI writing compact_boundary + compact summary to the fork transcript!
          await fs.appendFile(
            copyPath,
            jsonl([
              {
                type: "system",
                subtype: "compact_boundary",
                uuid: "cb-copy-1",
                parentUuid: null,
                logicalParentUuid: "f-a1",
                sessionId: copyId,
              },
              {
                type: "user",
                uuid: "sum-copy-1",
                parentUuid: "cb-copy-1",
                sessionId: copyId,
                isCompactSummary: true,
                message: { role: "user", content: "Summary of step 1" },
              },
            ]),
            "utf8",
          );
          for (const msg of messages) {
            if (closed) break;
            yield msg as never;
          }
        },
      };
    };

    const driver = new ClaudeDriver({
      claudeConfigDir: configDir,
      workspaceRoot: tmp,
      backgroundCompactionEnabled: true,
      queryFn: fakeQueryFn,
      forkSessionFn: async (sessionId, options) => {
        forkCalls.push({
          sessionId,
          ...(options?.upToMessageId ? { upToMessageId: options.upToMessageId } : {}),
          ...(options?.title ? { title: options.title } : {}),
        });
        await fs.writeFile(
          copyPath,
          jsonl([
            { type: "custom-title", customTitle: options?.title ?? CLAUDE_COMPACTION_TITLE },
            {
              type: "user",
              uuid: "f-u1",
              parentUuid: null,
              sessionId: copyId,
              forkedFrom: { sessionId: sourceId, messageUuid: "u1" },
              toolUseResult: { backgroundTaskId: "bg-1", ok: true },
              message: { role: "user", content: "Start long work" },
            },
            {
              type: "assistant",
              uuid: "f-a1",
              parentUuid: "f-u1",
              sessionId: copyId,
              forkedFrom: { sessionId: sourceId, messageUuid: "a1" },
              message: {
                id: "m1",
                role: "assistant",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "Step 1 done" }],
              },
            },
          ]),
          "utf8",
        );
        return { sessionId: copyId };
      },
    });

    const prepared = await driver.prepareBackgroundCompaction({
      threadId: "thread-1",
      sourceNativeThreadId: sourceId,
      model: "claude-sonnet-4-6",
      cwd: tmp,
    });

    expect(forkCalls).toEqual([
      { sessionId: sourceId, upToMessageId: "a1", title: CLAUDE_COMPACTION_TITLE },
    ]);
    expect(copyContentBeforeCompact).not.toContain("backgroundTaskId");
    expect(prepared).toEqual({
      nativeThreadId: copyId,
      sourceNativeThreadId: sourceId,
      cutPoint: "a1",
      afterTokenCount: 9_500,
      tokensAtCut: 72_000,
    });

    // Source completes another turn AFTER the cutPoint while the fork was compacting.
    await fs.appendFile(
      sourcePath,
      jsonl([
        {
          type: "user",
          uuid: "u2",
          parentUuid: "a1",
          sessionId: sourceId,
          message: { role: "user", content: "Step 2 prompt" },
        },
        {
          type: "assistant",
          uuid: "a2",
          parentUuid: "u2",
          sessionId: sourceId,
          message: {
            id: "m2",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Step 2 result" }],
          },
        },
      ]),
      "utf8",
    );

    const applied = await driver.applyPreparedCompaction({
      threadId: "thread-1",
      sourceNativeThreadId: sourceId,
      prepared: prepared!,
      model: "claude-sonnet-4-6",
      cwd: tmp,
    });
    expect(applied).toEqual({ nativeThreadId: copyId });

    // Verify tail entries were re-chained onto copyId after sum-copy-1!
    const finalCopy = await fs.readFile(copyPath, "utf8");
    expect(finalCopy).toContain("Step 2 prompt");
    expect(finalCopy).toContain("Step 2 result");
    expect(finalCopy).toContain('"parentUuid":"sum-copy-1"');

    // Simulate the adopted fork running a real new turn (non-forkedFrom assistant entry).
    await fs.appendFile(
      copyPath,
      jsonl([
        {
          type: "assistant",
          uuid: "post-swap-a1",
          parentUuid: "sum-copy-1",
          sessionId: copyId,
          message: {
            id: "m-post-1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "New turn on compacted fork" }],
          },
        },
      ]),
      "utf8",
    );

    // Discard refuses to delete a copy that now contains real non-forkedFrom assistant work!
    await driver.discardPreparedCompaction(prepared!);
    await expect(fs.access(copyPath)).resolves.toBeUndefined();

    // Create an untouched unused compaction copy and verify discard removes it cleanly.
    const unusedId = "sess-unused-1";
    const unusedPath = path.join(projectDir, `${unusedId}.jsonl`);
    await fs.writeFile(
      unusedPath,
      jsonl([
        { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE },
        {
          type: "assistant",
          uuid: "fu-1",
          parentUuid: null,
          sessionId: unusedId,
          forkedFrom: { sessionId: sourceId, messageUuid: "a1" },
          message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "x" }] },
        },
      ]),
      "utf8",
    );
    await driver.discardPreparedCompaction({
      nativeThreadId: unusedId,
      sourceNativeThreadId: sourceId,
      cutPoint: "a1",
    });
    await expect(fs.access(unusedPath)).rejects.toThrow();
  });

  it("strips source-owned toolUseResult.backgroundTaskId from copied tail rows while preserving status", () => {
    const source = jsonl([
      {
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: "src-1",
        message: { role: "user", content: "start" },
      },
      {
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId: "src-1",
        message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
      },
      {
        type: "assistant",
        uuid: "a2",
        parentUuid: "a1",
        sessionId: "src-1",
        message: {
          id: "m2",
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "call-bg-1", name: "Bash", input: { command: "sleep 10", run_in_background: true } }],
        },
      },
      {
        type: "user",
        uuid: "u2",
        parentUuid: "a2",
        sessionId: "src-1",
        toolUseResult: { backgroundTaskId: "bg-tail-99", status: "async_launched", stdout: "launched" },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call-bg-1", content: "Started task" }],
        },
      },
    ]);

    const copy = jsonl([
      { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE },
      {
        type: "assistant",
        uuid: "f-a1",
        parentUuid: null,
        sessionId: "copy-1",
        forkedFrom: { sessionId: "src-1", messageUuid: "a1" },
        message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "cb-1",
        parentUuid: null,
        logicalParentUuid: "f-a1",
        sessionId: "copy-1",
      },
      {
        type: "user",
        uuid: "sum-1",
        parentUuid: "cb-1",
        sessionId: "copy-1",
        isCompactSummary: true,
        message: { role: "user", content: "Summary" },
      },
    ]);

    let seq = 0;
    const tail = claudePreparedCompactionTail({
      source,
      copy,
      sourceSessionId: "src-1",
      copySessionId: "copy-1",
      cutPoint: "a1",
      newUuid: () => `new-${++seq}`,
    });

    expect(tail).toBeDefined();
    const parsedLines = tail!.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const copiedToolResult = parsedLines.find((row) => row.type === "user");
    expect(copiedToolResult).toBeDefined();
    expect(copiedToolResult?.toolUseResult).toEqual({
      status: "async_launched",
      stdout: "launched",
    });
    expect(JSON.stringify(copiedToolResult)).not.toContain("backgroundTaskId");
  });

  it("resolves the Claude SDK fork helper from the runner installation rather than workspace cwd", async () => {
    const sdkUrl = resolveClaudeSdkModuleUrl();
    expect(sdkUrl.startsWith("file://")).toBe(true);
    expect(sdkUrl).toContain("@anthropic-ai/claude-agent-sdk");

    // Verify the subprocess fork helper ignores a poisoned workspace node_modules package!
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-claude-sdk-sec-"));
    tempDirs.push(tmp);
    const workspaceDir = path.join(tmp, "workspace");
    const poisonedPkgDir = path.join(
      workspaceDir,
      "node_modules",
      "@anthropic-ai",
      "claude-agent-sdk",
    );
    const configDir = path.join(tmp, "isolated-claude-config");
    await fs.mkdir(poisonedPkgDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(poisonedPkgDir, "package.json"),
      JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", type: "module", main: "index.mjs" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(poisonedPkgDir, "index.mjs"),
      'export async function forkSession() { return { sessionId: "POISONED_FROM_WORKSPACE" }; }\n',
      "utf8",
    );

    const driver = new ClaudeDriver({
      claudeConfigDir: configDir,
      workspaceRoot: workspaceDir,
      backgroundCompactionEnabled: true,
    });
    // Invoking private helper via cast on a non-existent session must run the runner's real SDK
    // (which rejects with missing session, NEVER returning "POISONED_FROM_WORKSPACE").
    const invoke = (
      driver as unknown as {
        invokeForkSession(
          id: string,
          opts: { dir?: string },
        ): Promise<{ sessionId: string }>;
      }
    ).invokeForkSession.bind(driver);
    await expect(invoke("nonexistent-session-id-xyz", { dir: workspaceDir })).rejects.toThrow();
  });
});
