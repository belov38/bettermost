import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveWorkspaceCwd, WorkspacePathError } from "../src/core/workspace.js";

const execFileAsync = promisify(execFile);

describe("resolveWorkspaceCwd", () => {
  let tmpBase: string;
  let workspaceRoot: string;
  let outsideDir: string;

  beforeEach(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "bm-ws-test-"));
    workspaceRoot = path.join(tmpBase, "workspace");
    outsideDir = path.join(tmpBase, "workspace-evil");
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it("creates a per-thread scratch directory when cwd is omitted or empty", async () => {
    const resolved = await resolveWorkspaceCwd({
      workspaceRoot,
      threadId: "thread_abc123",
    });
    const realRoot = await fs.realpath(workspaceRoot);
    expect(resolved).toBe(path.join(realRoot, "threads", "thread_abc123"));
    const stat = await fs.stat(resolved);
    expect(stat.isDirectory()).toBe(true);
  });

  it("resolves valid relative and absolute directories inside workspaceRoot", async () => {
    const repoDir = path.join(workspaceRoot, "repos", "app");
    await fs.mkdir(repoDir, { recursive: true });
    const realRepo = await fs.realpath(repoDir);

    const fromRel = await resolveWorkspaceCwd({
      workspaceRoot,
      threadId: "t1",
      requestedCwd: "repos/app",
    });
    expect(fromRel).toBe(realRepo);

    const fromAbs = await resolveWorkspaceCwd({
      workspaceRoot,
      threadId: "t1",
      requestedCwd: repoDir,
    });
    expect(fromAbs).toBe(realRepo);
  });

  it("rejects path traversal and sibling-prefix escapes", async () => {
    await expect(
      resolveWorkspaceCwd({
        workspaceRoot,
        threadId: "t1",
        requestedCwd: "../workspace-evil",
      }),
    ).rejects.toThrow(WorkspacePathError);

    await expect(
      resolveWorkspaceCwd({
        workspaceRoot,
        threadId: "t1",
        requestedCwd: outsideDir,
      }),
    ).rejects.toThrow(WorkspacePathError);

    await expect(
      resolveWorkspaceCwd({
        workspaceRoot,
        threadId: "../evil",
      }),
    ).rejects.toThrow(WorkspacePathError);
  });

  it("rejects symlink escapes pointing outside workspaceRoot (existing and nested non-existent)", async () => {
    const escapeLink = path.join(workspaceRoot, "escape-link");
    await fs.symlink(outsideDir, escapeLink);

    await expect(
      resolveWorkspaceCwd({
        workspaceRoot,
        threadId: "t1",
        requestedCwd: "escape-link",
      }),
    ).rejects.toThrow(WorkspacePathError);

    await expect(
      resolveWorkspaceCwd({
        workspaceRoot,
        threadId: "t1",
        requestedCwd: "escape-link/nested/nonexistent",
      }),
    ).rejects.toThrow(WorkspacePathError);
  });

  it("allows internal symlinks whose resolved target stays inside workspaceRoot", async () => {
    const targetDir = path.join(workspaceRoot, "real-project");
    await fs.mkdir(targetDir, { recursive: true });
    const internalLink = path.join(workspaceRoot, "current");
    await fs.symlink(targetDir, internalLink);

    const resolved = await resolveWorkspaceCwd({
      workspaceRoot,
      threadId: "t1",
      requestedCwd: "current",
    });
    expect(resolved).toBe(await fs.realpath(targetDir));
  });

  it("creates nested subdirectories segment-by-segment and rejects non-directory intermediate files", async () => {
    const nested = await resolveWorkspaceCwd({
      workspaceRoot,
      threadId: "t1",
      requestedCwd: "a/b/c",
    });
    const realRoot = await fs.realpath(workspaceRoot);
    expect(nested).toBe(path.join(realRoot, "a", "b", "c"));
    expect((await fs.lstat(nested)).isDirectory()).toBe(true);

    const filePath = path.join(workspaceRoot, "not-a-dir");
    await fs.writeFile(filePath, "hello", "utf8");
    await expect(
      resolveWorkspaceCwd({
        workspaceRoot,
        threadId: "t1",
        requestedCwd: "not-a-dir/child",
      }),
    ).rejects.toThrow(WorkspacePathError);
  });

  it("rejects FIFO (named pipe) components immediately without hanging", async () => {
    const fifoPath = path.join(workspaceRoot, "named-pipe");
    await execFileAsync("mkfifo", [fifoPath]);

    await expect(
      resolveWorkspaceCwd({
        workspaceRoot,
        threadId: "t1",
        requestedCwd: "named-pipe",
      }),
    ).rejects.toThrow(WorkspacePathError);

    await expect(
      resolveWorkspaceCwd({
        workspaceRoot,
        threadId: "t1",
        requestedCwd: "named-pipe/child",
      }),
    ).rejects.toThrow(WorkspacePathError);
  });
});
