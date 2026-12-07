import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const CODEX_OWNERSHIP_FILENAME = ".bettermost-managed-auth";
export const OPENCODE_OWNERSHIP_FILENAME = ".bettermost-managed-upstreams.json";

export function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export async function atomicWriteFile0600(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.tmp-${crypto.randomBytes(8).toString("hex")}`);
  await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, filePath);
}

export async function isCodexAuthOwnedByBettermost(codexHome: string): Promise<boolean> {
  const resolved = path.resolve(codexHome);
  const authPath = path.join(resolved, "auth.json");
  const markerPath = path.join(resolved, CODEX_OWNERSHIP_FILENAME);
  try {
    const [authRaw, markerRaw] = await Promise.all([
      fs.readFile(authPath, "utf8"),
      fs.readFile(markerPath, "utf8"),
    ]);
    const trimmed = authRaw.trim();
    if (trimmed.length <= 2 || trimmed === "{}") {
      return false;
    }
    const parsed = JSON.parse(markerRaw) as { managed_by?: unknown; auth_sha256?: unknown };
    return (
      parsed.managed_by === "bettermost" &&
      typeof parsed.auth_sha256 === "string" &&
      parsed.auth_sha256 === sha256Hex(authRaw)
    );
  } catch {
    return false;
  }
}

export interface CodexAuthFileSnapshot {
  readonly state: "absent" | "present" | "error";
  readonly sha256?: string;
  readonly wasOwnedByBettermost?: boolean;
}

export async function captureCodexAuthSnapshot(codexHome: string): Promise<CodexAuthFileSnapshot> {
  const authPath = path.join(path.resolve(codexHome), "auth.json");
  try {
    const raw = await fs.readFile(authPath, "utf8");
    const wasOwnedByBettermost = await isCodexAuthOwnedByBettermost(codexHome);
    return {
      state: "present",
      sha256: sha256Hex(raw),
      wasOwnedByBettermost,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { state: "absent", wasOwnedByBettermost: false };
    }
    // Treat non-ENOENT read errors as unknown so we never falsely claim ownership.
    return { state: "error", wasOwnedByBettermost: false };
  }
}

export async function recordCodexAuthOwnershipIfModified(
  codexHome: string,
  before: CodexAuthFileSnapshot,
): Promise<boolean> {
  // Never claim ownership when pre-login state was unreadable OR an external (unowned) file already existed (P1-2).
  if (before.state === "error") {
    return false;
  }
  if (before.state === "present" && !before.wasOwnedByBettermost) {
    return false;
  }

  const resolved = path.resolve(codexHome);
  const authPath = path.join(resolved, "auth.json");
  const markerPath = path.join(resolved, CODEX_OWNERSHIP_FILENAME);
  let authRaw: string;
  try {
    authRaw = await fs.readFile(authPath, "utf8");
  } catch {
    return false;
  }
  const trimmed = authRaw.trim();
  if (trimmed.length <= 2 || trimmed === "{}") {
    return false;
  }
  const afterHash = sha256Hex(authRaw);
  // If previously Bettermost-owned and unchanged, keep existing marker as-is without claiming external writes.
  if (before.state === "present" && before.sha256 === afterHash) {
    return false;
  }
  const payload = JSON.stringify({
    managed_by: "bettermost",
    auth_sha256: afterHash,
  });
  await atomicWriteFile0600(markerPath, `${payload}\n`);
  return true;
}

export async function recordCodexAuthOwnership(codexHome: string): Promise<void> {
  const resolved = path.resolve(codexHome);
  const authPath = path.join(resolved, "auth.json");
  const markerPath = path.join(resolved, CODEX_OWNERSHIP_FILENAME);
  const authRaw = await fs.readFile(authPath, "utf8");
  const payload = JSON.stringify({
    managed_by: "bettermost",
    auth_sha256: sha256Hex(authRaw),
  });
  await atomicWriteFile0600(markerPath, `${payload}\n`);
}

export async function clearCodexAuthOwnership(codexHome: string): Promise<void> {
  const markerPath = path.join(path.resolve(codexHome), CODEX_OWNERSHIP_FILENAME);
  await fs.rm(markerPath, { force: true });
}

export function resolveOpenCodeOwnershipPath(authJsonPath: string): string {
  return path.join(path.dirname(path.resolve(authJsonPath)), OPENCODE_OWNERSHIP_FILENAME);
}

export function hashOpenCodeUpstreamEntry(entry: unknown): string {
  return sha256Hex(JSON.stringify(entry));
}

export function readManagedOpenCodeUpstreamIdsSync(
  authJsonPath: string,
  authDoc: Record<string, unknown>,
): Set<string> {
  const managed = new Set<string>();
  const markerPath = resolveOpenCodeOwnershipPath(authJsonPath);
  try {
    if (!fsSync.existsSync(markerPath)) {
      return managed;
    }
    const parsed = JSON.parse(fsSync.readFileSync(markerPath, "utf8")) as {
      managed_by?: unknown;
      upstreams?: Record<string, unknown>;
    };
    if (parsed.managed_by !== "bettermost" || !parsed.upstreams || typeof parsed.upstreams !== "object") {
      return managed;
    }
    for (const [id, expectedHash] of Object.entries(parsed.upstreams)) {
      if (typeof expectedHash !== "string" || !(id in authDoc)) {
        continue;
      }
      if (hashOpenCodeUpstreamEntry(authDoc[id]) === expectedHash) {
        managed.add(id);
      }
    }
  } catch {
    // Ignore unreadable or malformed ownership marker (fail closed: treat as unmanaged)
  }
  return managed;
}

export async function readManagedOpenCodeUpstreamHashes(
  authJsonPath: string,
): Promise<Record<string, string>> {
  const markerPath = resolveOpenCodeOwnershipPath(authJsonPath);
  try {
    const raw = await fs.readFile(markerPath, "utf8");
    const parsed = JSON.parse(raw) as {
      managed_by?: unknown;
      upstreams?: Record<string, unknown>;
    };
    if (parsed.managed_by !== "bettermost" || !parsed.upstreams || typeof parsed.upstreams !== "object") {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.upstreams)) {
      if (typeof v === "string" && v.length > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function writeManagedOpenCodeUpstreamHashes(
  authJsonPath: string,
  upstreams: Record<string, string>,
): Promise<void> {
  const markerPath = resolveOpenCodeOwnershipPath(authJsonPath);
  if (Object.keys(upstreams).length === 0) {
    await fs.rm(markerPath, { force: true });
    return;
  }
  const payload = JSON.stringify({
    managed_by: "bettermost",
    upstreams,
  });
  await atomicWriteFile0600(markerPath, `${payload}\n`);
}
