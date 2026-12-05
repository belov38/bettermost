import * as fsConstants from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

const SAFE_THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const OPEN_DIR_NOFOLLOW_FLAGS =
  fsConstants.constants.O_RDONLY |
  (fsConstants.constants.O_NOFOLLOW ?? 0) |
  (fsConstants.constants.O_DIRECTORY ?? 0) |
  (fsConstants.constants.O_NONBLOCK ?? 0);

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSymlinkOpenError(code: string | undefined): boolean {
  // Linux returns ELOOP on O_NOFOLLOW symlink; macOS/BSD can also return ELOOP or EMLINK
  return code === "ELOOP" || code === "EMLINK";
}

async function openAndVerifyRealDirectory(dirPath: string, realRoot: string): Promise<string> {
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(dirPath, OPEN_DIR_NOFOLLOW_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOTDIR") {
      // macOS/BSD returns ENOTDIR (rather than ELOOP) when O_NOFOLLOW | O_DIRECTORY hits a symlink.
      // lstat() never blocks on FIFOs and lets us distinguish symlinks from non-directory entries.
      try {
        const st = await fs.lstat(dirPath);
        if (st.isSymbolicLink()) {
          const symlinkErr = new Error(`Symlink encountered at "${dirPath}"`) as NodeJS.ErrnoException;
          symlinkErr.code = "ELOOP";
          throw symlinkErr;
        }
      } catch (lstatErr) {
        if ((lstatErr as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
          throw lstatErr;
        }
      }
      throw new WorkspacePathError(`Requested cwd component "${dirPath}" is not a directory`);
    }
    throw err;
  }
  try {
    const stat = await fh.stat();
    if (!stat.isDirectory()) {
      throw new WorkspacePathError(`Requested cwd component "${dirPath}" is not a directory`);
    }
    const verifiedReal = await fs.realpath(dirPath);
    if (!isWithinRoot(realRoot, verifiedReal)) {
      throw new WorkspacePathError(
        `Resolved cwd "${verifiedReal}" escapes workspace root "${realRoot}"`,
      );
    }
    return verifiedReal;
  } finally {
    await fh.close();
  }
}

/**
 * Walks and creates subdirectories one segment at a time, using `O_RDONLY | O_NOFOLLOW`
 * descriptors to reject symlinks at open time and verifying `realpath` against `realRoot`
 * on every step. (Note: Node.js does not expose POSIX `mkdirat`/`openat`, so segment-wise
 * `O_NOFOLLOW` verification narrows the TOCTOU window to the tightest bound available in Node.)
 */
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

    try {
      current = await openAndVerifyRealDirectory(next, realRoot);
      continue;
    } catch (err) {
      if (err instanceof WorkspacePathError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException | undefined)?.code;

      if (isSymlinkOpenError(code)) {
        // Explicit symlink encountered: resolve target and verify it stays strictly within realRoot
        const resolvedLink = await fs.realpath(next);
        if (!isWithinRoot(realRoot, resolvedLink)) {
          throw new WorkspacePathError(
            `Resolved cwd "${resolvedLink}" escapes workspace root "${realRoot}" via symlink`,
          );
        }
        current = await openAndVerifyRealDirectory(resolvedLink, realRoot);
        continue;
      }

      if (code !== "ENOENT") {
        throw err;
      }
    }

    // Segment does not exist yet: create single directory (non-recursive), then verify via O_NOFOLLOW
    try {
      await fs.mkdir(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw err;
      }
    }

    try {
      current = await openAndVerifyRealDirectory(next, realRoot);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (isSymlinkOpenError(code)) {
        throw new WorkspacePathError(
          `Symlink raced into place at "${next}" during workspace creation`,
        );
      }
      throw err;
    }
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

  // Final O_NOFOLLOW descriptor + realpath verification
  return openAndVerifyRealDirectory(resolvedDir, realRoot);
}
