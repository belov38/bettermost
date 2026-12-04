import * as fs from "node:fs/promises";
import * as path from "node:path";

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

const SAFE_THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function ensureDirectorySegmentBySegment(
  realRoot: string,
  relativePath: string,
): Promise<string> {
  const segments = relativePath
    .split(path.sep)
    .filter((seg) => seg.length > 0 && seg !== ".");

  let current = realRoot;

  for (const segment of segments) {
    if (segment === "..") {
      throw new WorkspacePathError("Workspace path must not traverse above workspace root");
    }

    const next = path.join(current, segment);

    let lstatResult: Awaited<ReturnType<typeof fs.lstat>> | undefined;
    try {
      lstatResult = await fs.lstat(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    if (!lstatResult) {
      try {
        await fs.mkdir(next);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") {
          throw err;
        }
      }
      // Re-lstat immediately to ensure no symlink raced into place
      lstatResult = await fs.lstat(next);
    }

    if (lstatResult.isSymbolicLink()) {
      const resolvedLink = await fs.realpath(next);
      if (!isWithinRoot(realRoot, resolvedLink)) {
        throw new WorkspacePathError(
          `Resolved cwd "${resolvedLink}" escapes workspace root "${realRoot}" via symlink`,
        );
      }
      const targetStat = await fs.stat(resolvedLink);
      if (!targetStat.isDirectory()) {
        throw new WorkspacePathError(`Requested cwd component "${next}" is not a directory`);
      }
      current = resolvedLink;
      continue;
    }

    if (!lstatResult.isDirectory()) {
      throw new WorkspacePathError(`Requested cwd component "${next}" is not a directory`);
    }

    const verifiedReal = await fs.realpath(next);
    if (!isWithinRoot(realRoot, verifiedReal)) {
      throw new WorkspacePathError(
        `Resolved cwd "${verifiedReal}" escapes workspace root "${realRoot}"`,
      );
    }
    current = verifiedReal;
  }

  return current;
}

export async function resolveWorkspaceCwd(input: {
  readonly workspaceRoot: string;
  readonly threadId: string;
  readonly requestedCwd?: string;
}): Promise<string> {
  await fs.mkdir(input.workspaceRoot, { recursive: true });
  const realRoot = await fs.realpath(input.workspaceRoot);
  const normalizedRoot = path.resolve(input.workspaceRoot);

  const trimmedCwd = input.requestedCwd?.trim() ?? "";

  let relativeFromRoot: string;
  if (trimmedCwd.length === 0) {
    if (!SAFE_THREAD_ID.test(input.threadId) || input.threadId.includes("..")) {
      throw new WorkspacePathError(
        `Unsafe threadId for workspace scratch directory: "${input.threadId}"`,
      );
    }
    relativeFromRoot = path.join("threads", input.threadId);
  } else {
    if (trimmedCwd.includes("\0")) {
      throw new WorkspacePathError("Workspace path must not contain null bytes");
    }
    const candidate = path.isAbsolute(trimmedCwd)
      ? path.resolve(trimmedCwd)
      : path.resolve(realRoot, trimmedCwd);

    if (isWithinRoot(realRoot, candidate)) {
      relativeFromRoot = path.relative(realRoot, candidate);
    } else if (isWithinRoot(normalizedRoot, candidate)) {
      relativeFromRoot = path.relative(normalizedRoot, candidate);
    } else {
      throw new WorkspacePathError(
        `Requested cwd "${trimmedCwd}" escapes workspace root "${realRoot}"`,
      );
    }
  }

  const resolvedDir = await ensureDirectorySegmentBySegment(realRoot, relativeFromRoot);

  // Final post-walk lstat + realpath verification
  const finalLstat = await fs.lstat(resolvedDir);
  if (!finalLstat.isDirectory()) {
    throw new WorkspacePathError(`Final cwd "${resolvedDir}" is not a directory`);
  }
  const finalReal = await fs.realpath(resolvedDir);
  if (!isWithinRoot(realRoot, finalReal)) {
    throw new WorkspacePathError(`Final cwd "${finalReal}" escapes workspace root "${realRoot}"`);
  }

  return finalReal;
}
