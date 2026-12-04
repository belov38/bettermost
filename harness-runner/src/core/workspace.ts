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

async function resolveRealpathWithMissingTail(targetPath: string): Promise<string> {
  const missingSegments: string[] = [];
  let current = path.resolve(targetPath);

  while (true) {
    try {
      const realExisting = await fs.realpath(current);
      return missingSegments.length === 0
        ? realExisting
        : path.join(realExisting, ...missingSegments.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(targetPath);
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export async function resolveWorkspaceCwd(input: {
  readonly workspaceRoot: string;
  readonly threadId: string;
  readonly requestedCwd?: string;
}): Promise<string> {
  await fs.mkdir(input.workspaceRoot, { recursive: true });
  const realRoot = await fs.realpath(input.workspaceRoot);

  const trimmedCwd = input.requestedCwd?.trim() ?? "";

  let candidate: string;
  if (trimmedCwd.length === 0) {
    if (!SAFE_THREAD_ID.test(input.threadId) || input.threadId.includes("..")) {
      throw new WorkspacePathError(`Unsafe threadId for workspace scratch directory: "${input.threadId}"`);
    }
    candidate = path.join(realRoot, "threads", input.threadId);
  } else {
    if (trimmedCwd.includes("\0")) {
      throw new WorkspacePathError("Workspace path must not contain null bytes");
    }
    candidate = path.isAbsolute(trimmedCwd)
      ? path.resolve(trimmedCwd)
      : path.resolve(realRoot, trimmedCwd);
  }

  const normalizedRoot = path.resolve(input.workspaceRoot);

  // First check lexical containment (allowing either configured root or realpath root)
  if (!isWithinRoot(realRoot, candidate) && !isWithinRoot(normalizedRoot, candidate)) {
    throw new WorkspacePathError(
      `Requested cwd "${trimmedCwd || candidate}" escapes workspace root "${realRoot}"`,
    );
  }

  // Resolve symlinks (including ancestors for not-yet-created subdirectories)
  const resolvedReal = await resolveRealpathWithMissingTail(candidate);
  if (!isWithinRoot(realRoot, resolvedReal)) {
    throw new WorkspacePathError(
      `Resolved cwd "${resolvedReal}" escapes workspace root "${realRoot}" via symlink`,
    );
  }

  // Ensure the target directory exists (or is already a directory)
  try {
    const stat = await fs.stat(resolvedReal);
    if (!stat.isDirectory()) {
      throw new WorkspacePathError(`Requested cwd "${resolvedReal}" is not a directory`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      await fs.mkdir(resolvedReal, { recursive: true });
    } else {
      throw err;
    }
  }

  // Final post-creation realpath check to guard against race/symlink tricks
  const finalReal = await fs.realpath(resolvedReal);
  if (!isWithinRoot(realRoot, finalReal)) {
    throw new WorkspacePathError(
      `Final cwd "${finalReal}" escapes workspace root "${realRoot}"`,
    );
  }

  return finalReal;
}
