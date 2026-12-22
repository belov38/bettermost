import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const MOCK_CODEX = fileURLToPath(
  new URL("../../fixtures/mockCodexAppServer.mjs", import.meta.url),
);
export const FAKE_AGY = fileURLToPath(new URL("../../helpers/fakeAgy.mjs", import.meta.url));
export const AGY_FIXTURES = fileURLToPath(
  new URL("../../fixtures/antigravity/", import.meta.url),
);
export const E2E_FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));

/**
 * Writes an executable shell wrapper that runs a Node fake CLI with the current Node binary.
 * `env` is exported by the wrapper itself: the runner passes only allowlisted variables to
 * provider CLIs, so scenario knobs must not travel through the runner's environment.
 */
export async function writeFakeBin(
  dir: string,
  name: string,
  script: string,
  env: Record<string, string> = {},
): Promise<string> {
  const binPath = path.join(dir, name);
  const exports = Object.entries(env)
    .map(([key, value]) => `export ${key}=${shellQuote(value)}\n`)
    .join("");
  await fs.writeFile(
    binPath,
    `#!/bin/sh\n${exports}exec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
    { mode: 0o755 },
  );
  return binPath;
}

/** Single-quotes a value for /bin/sh so `$`, backticks and spaces stay literal. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function makeTmpDir(
  prefix: string,
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  // realpath: macOS tmpdir is a symlink, and the runner resolves workspace paths.
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  return { dir, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

export async function readJsonl<T = Record<string, unknown>>(file: string): Promise<T[]> {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
