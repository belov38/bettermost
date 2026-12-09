import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  antigravityTarget,
  ManagedCliInstaller,
  parseAntigravityManifest,
  pinnedAntigravityAsset,
  type CliReleaseAsset,
  type CliVersionsFile,
} from "../src/core/cliInstaller.js";

const STORAGE = "https://storage.googleapis.com/antigravity-public/antigravity-cli";
const sha512Of = (b: Buffer) => createHash("sha512").update(b).digest("hex");

let work: string;
let server: Server;
let baseUrl: string;
let requests = 0;
const blobs = new Map<string, Buffer>();

function makeTar(name: string, build: (dir: string) => void): Buffer {
  const dir = mkdtempSync(path.join(work, "src-"));
  build(dir);
  const out = path.join(work, `${name}.tar.gz`);
  execFileSync("tar", ["-czf", out, "-C", dir, ...readdirSync(dir).sort()]);
  return readFileSync(out);
}
const script = (v: string) => `#!/bin/sh\necho ${v}\n`;
const goodTar = (v: string) => makeTar(`good-${v}`, (d) => writeFileSync(path.join(d, "antigravity"), script(v)));

function register(file: string, buf: Buffer, version: string, sha = sha512Of(buf)): CliReleaseAsset {
  blobs.set(`/${file}`, buf);
  return { version, url: `${baseUrl}/${file}`, sha512: sha, executableName: "antigravity" };
}

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), "cli-installer-"));
  server = createServer((req, res) => {
    requests++;
    const b = blobs.get(req.url ?? "");
    if (!b) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader("content-length", b.length);
    res.end(b);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (server.listening) await new Promise((r) => server.close(r));
  rmSync(work, { recursive: true, force: true });
});

let root: string;
const validateOk = async () => {};
const mk = (validate = validateOk) => new ManagedCliInstaller({ rootDir: root, tool: "antigravity", validate });
beforeEach(() => {
  root = mkdtempSync(path.join(work, "root-"));
  requests = 0;
});

describe("ManagedCliInstaller", () => {
  it("installs, verifies and points current at the new version", async () => {
    const asset = register("a.tgz", goodTar("1.5.26"), "1.5.26");
    const inst = mk();
    expect(inst.status().phase).toBe("idle");
    const exe = await inst.ensure(asset);
    const dir = path.join(root, "antigravity", `1.5.26-${asset.sha512.slice(0, 12)}`);
    expect(exe).toBe(path.join(dir, "antigravity"));
    expect(statSync(exe).mode & 0o777).toBe(0o755);
    expect(readFileSync(exe, "utf8")).toBe(script("1.5.26"));
    expect(inst.status()).toEqual({ phase: "ready", version: "1.5.26" });
    expect(readlinkSync(path.join(root, "antigravity", "current"))).toContain(path.basename(dir));
    expect(await inst.currentExecutable()).toBe(path.join(root, "antigravity", "current", "antigravity"));
    expect(readdirSync(path.join(root, "antigravity")).filter((n) => n.endsWith(".partial"))).toEqual([]);
  });

  it("is idempotent when the version is already installed", async () => {
    const asset = register("a.tgz", goodTar("1.5.26"), "1.5.26");
    const inst = mk();
    await inst.ensure(asset);
    requests = 0;
    await mk().ensure(asset);
    expect(requests).toBe(0);
  });

  it("rejects sha512 mismatch and leaves current untouched", async () => {
    const v1 = register("v1.tgz", goodTar("1"), "1.0.0");
    const inst = mk();
    await inst.ensure(v1);
    const before = readlinkSync(path.join(root, "antigravity", "current"));
    const bad = register("v2.tgz", goodTar("2"), "2.0.0", "0".repeat(128));
    await expect(inst.ensure(bad)).rejects.toThrow(/checksum/);
    expect(inst.status().phase).toBe("failed");
    expect(readlinkSync(path.join(root, "antigravity", "current"))).toBe(before);
    expect(readdirSync(path.join(root, "antigravity")).filter((n) => n.endsWith(".partial"))).toEqual([]);
  });

  it("does not switch current when validate fails", async () => {
    const v1 = register("v1.tgz", goodTar("1"), "1.0.0");
    await mk().ensure(v1);
    const before = readlinkSync(path.join(root, "antigravity", "current"));
    const v2 = register("v2.tgz", goodTar("2"), "2.0.0");
    const inst = mk(async () => {
      throw new Error("boom");
    });
    await expect(inst.ensure(v2)).rejects.toThrow(/boom/);
    expect(readlinkSync(path.join(root, "antigravity", "current"))).toBe(before);
  });

  it("rejects archives with extra or non-regular entries", async () => {
    const extra = register(
      "extra.tgz",
      makeTar("extra", (d) => {
        writeFileSync(path.join(d, "antigravity"), script("x"));
        writeFileSync(path.join(d, "evil"), "x");
      }),
      "3.0.0",
    );
    await expect(mk().ensure(extra)).rejects.toThrow(/unexpected archive/);
    const link = register(
      "link.tgz",
      makeTar("link", (d) => symlinkSync("/bin/sh", path.join(d, "antigravity"))),
      "3.0.1",
    );
    const inst = mk();
    await expect(inst.ensure(link)).rejects.toThrow(/unexpected archive/);
    expect(inst.status().phase).toBe("failed");
  });

  it("cleans *.partial leftovers on next ensure", async () => {
    const leftover = path.join(root, "antigravity", "x.partial");
    mkdirSync(leftover, { recursive: true });
    writeFileSync(path.join(leftover, "archive"), "junk");
    await mk().ensure(register("a.tgz", goodTar("1"), "1.0.0"));
    expect(readdirSync(path.join(root, "antigravity")).includes("x.partial")).toBe(false);
  });

  it("recovers from a stale lock left by a dead process", async () => {
    mkdirSync(path.join(root, "antigravity"), { recursive: true });
    writeFileSync(path.join(root, "antigravity", ".lock"), "2147483646");
    await mk().ensure(register("a.tgz", goodTar("1"), "1.0.0"));
    expect(readdirSync(path.join(root, "antigravity")).includes(".lock")).toBe(false);
  });

  it.each([
    ["own pid (pid reuse after container restart)", () => JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString() })],
    ["other hostname", () => JSON.stringify({ pid: process.ppid, hostname: "some-other-pod", startedAt: new Date().toISOString() })],
    ["older than 15 minutes", () => JSON.stringify({ pid: process.ppid, hostname: hostname(), startedAt: new Date(Date.now() - 16 * 60_000).toISOString() })],
    ["legacy bare pid", () => String(process.pid)],
  ])("treats a lock as stale: %s", async (_n, content) => {
    mkdirSync(path.join(root, "antigravity"), { recursive: true });
    writeFileSync(path.join(root, "antigravity", ".lock"), content());
    await mk().ensure(register("a.tgz", goodTar("1"), "1.0.0"));
    expect(readdirSync(path.join(root, "antigravity")).includes(".lock")).toBe(false);
  });

  it("serializes two independent installers racing to reclaim the same stale lock", async () => {
    mkdirSync(path.join(root, "antigravity"), { recursive: true });
    writeFileSync(path.join(root, "antigravity", ".lock"), "2147483646");
    const asset = register("race.tgz", goodTar("1"), "1.0.0");

    let activeInstalls = 0;
    let maxConcurrent = 0;
    const makeSlow = () =>
      mk(async () => {
        activeInstalls++;
        maxConcurrent = Math.max(maxConcurrent, activeInstalls);
        await new Promise((r) => setTimeout(r, 80));
        activeInstalls--;
      });

    const [a, b] = await Promise.all([makeSlow().ensure(asset), makeSlow().ensure(asset)]);
    expect(a).toBe(b);
    expect(maxConcurrent).toBe(1);
    expect(requests).toBe(1);
    const entries = readdirSync(path.join(root, "antigravity"));
    expect(entries.some((e) => e.startsWith(".lock"))).toBe(false);
  });

  it("does not unlink a replacement lock owned by another installer on release", async () => {
    const asset = register("a.tgz", goodTar("1"), "1.0.0");
    const lockPath = path.join(root, "antigravity", ".lock");
    const replacementPayload = JSON.stringify({
      token: "other-owner-token",
      pid: process.ppid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
    });

    await mk(async () => {
      // Simulate our lock being reclaimed and replaced by another live process while we were running.
      rmSync(lockPath, { force: true });
      writeFileSync(lockPath, replacementPayload);
    }).ensure(asset);

    expect(readFileSync(lockPath, "utf8")).toBe(replacementPayload);
  });

  it("supersedes a stale reclaim guard via next generation without unlinking a concurrent live guard", async () => {
    const toolDir = path.join(root, "antigravity");
    mkdirSync(toolDir, { recursive: true });
    const lockPath = path.join(toolDir, ".lock");
    const lockContent = "2147483646";
    writeFileSync(lockPath, lockContent);
    const st = statSync(lockPath);
    const contentHash = createHash("sha256").update(lockContent).digest("hex").slice(0, 12);
    // Simulate a crashed earlier reclaimer that left a stale generation-0 guard behind.
    const staleGuard0 = path.join(toolDir, `.lock.reclaim.${st.dev}-${st.ino}-${contentHash}.0`);
    writeFileSync(
      staleGuard0,
      JSON.stringify({ pid: 2147483646, hostname: hostname(), startedAt: new Date(0).toISOString(), token: "dead" }),
    );

    const asset = register("guard-race.tgz", goodTar("1"), "1.0.0");
    let active = 0;
    let maxConcurrent = 0;
    const makeSlow = () =>
      mk(async () => {
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        await new Promise((r) => setTimeout(r, 60));
        active--;
      });

    const [a, b] = await Promise.all([makeSlow().ensure(asset), makeSlow().ensure(asset)]);
    expect(a).toBe(b);
    expect(maxConcurrent).toBe(1);
    expect(requests).toBe(1);
    // Stale generation-0 guard for the replaced inode is pruned once the winner holds its new lock.
    const entries = readdirSync(toolDir);
    expect(entries.some((e) => e.startsWith(".lock"))).toBe(false);
  });

  it("does not load or trust a non-executable file as current", async () => {
    const inst = mk();
    await inst.ensure(register("a.tgz", goodTar("1"), "1.0.0"));
    const exe = (await inst.currentExecutable())!;
    chmodSync(exe, 0o644);
    expect(await inst.currentExecutable()).toBeUndefined();
  });

  it("single-flight: two concurrent ensure() share one download", async () => {
    const asset = register("a.tgz", goodTar("1"), "1.0.0");
    const inst = mk();
    const [a, b] = await Promise.all([inst.ensure(asset), inst.ensure(asset)]);
    expect(a).toBe(b);
    expect(requests).toBe(1);
  });

  it("keeps current and previous, deletes older", async () => {
    const inst = mk();
    for (const v of ["1.0.0", "2.0.0", "3.0.0"]) await inst.ensure(register(`${v}.tgz`, goodTar(v), v));
    const dirs = readdirSync(path.join(root, "antigravity")).filter((n) => /^\d/.test(n));
    expect(dirs.map((d) => d.split("-")[0]).sort()).toEqual(["2.0.0", "3.0.0"]);
  });

  it("network error yields failed status with message", async () => {
    const asset = register("a.tgz", goodTar("1"), "1.0.0");
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise((r) => dead.close(r));
    const inst = mk();
    await expect(inst.ensure({ ...asset, url: `http://127.0.0.1:${port}/a.tgz` })).rejects.toThrow(/download/);
    expect(inst.status().phase).toBe("failed");
    expect(inst.status().error).toMatch(/download/);
  });

  it("aborts a stalled archive body download on deadline, cleans partial dir, and releases lock", async () => {
    const asset = register("stall.tgz", goodTar("1"), "1.0.0");
    const stalledServer = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.write(Buffer.from("partial-bytes"));
      // Keep body open without ending to simulate a stalled server.
    });
    await new Promise<void>((r) => stalledServer.listen(0, "127.0.0.1", r));
    const port = (stalledServer.address() as AddressInfo).port;
    try {
      const inst = new ManagedCliInstaller({
        rootDir: root,
        tool: "antigravity",
        validate: async () => undefined,
        downloadTimeoutMs: 150,
      });
      await expect(inst.ensure({ ...asset, url: `http://127.0.0.1:${port}/stall.tgz` })).rejects.toThrow(/timed out/i);
      expect(inst.status().phase).toBe("failed");
      expect(inst.status().error).toMatch(/timed out/i);
      const entries = readdirSync(path.join(root, "antigravity"));
      expect(entries.some((e) => e.endsWith(".partial") || e.startsWith(".lock"))).toBe(false);
    } finally {
      stalledServer.closeAllConnections?.();
      await new Promise((r) => stalledServer.close(r));
    }
  });

  it("currentExecutable is undefined when nothing is installed", async () => {
    expect(await mk().currentExecutable()).toBeUndefined();
  });
});

describe("antigravity release metadata", () => {
  const sha = "a".repeat(128);
  const good = (target: string, folder: string, file: string) => ({
    version: "1.5.26",
    url: `${STORAGE}/1.5.26-123456/${folder}/${file}`,
    sha512: sha.toUpperCase(),
  });

  it("maps platform/arch to targets", () => {
    expect(antigravityTarget("linux", "x64", false)).toBe("linux_amd64");
    expect(antigravityTarget("linux", "arm64", false)).toBe("linux_arm64");
    expect(antigravityTarget("linux", "x64", true)).toBe("linux_amd64_musl");
    expect(antigravityTarget("darwin", "arm64", false)).toBeUndefined();
    expect(antigravityTarget("linux", "ia32", false)).toBeUndefined();
  });

  it("parseAntigravityManifest accepts valid manifests", () => {
    const a = parseAntigravityManifest(good("linux_amd64", "linux-x64", "cli_linux_x64.tar.gz"), "linux_amd64");
    expect(a).toEqual({
      version: "1.5.26",
      url: `${STORAGE}/1.5.26-123456/linux-x64/cli_linux_x64.tar.gz`,
      sha512: sha,
      executableName: "antigravity",
    });
    expect(parseAntigravityManifest(good("", "linux-arm-musl", "cli_linux_arm64_musl.tar.gz"), "linux_arm64_musl")).toBeDefined();
  });

  it("parseAntigravityManifest rejects foreign hosts and mismatched paths", () => {
    const ok = good("", "linux-x64", "cli_linux_x64.tar.gz");
    expect(parseAntigravityManifest({ ...ok, url: ok.url.replace("storage.googleapis.com", "evil.example") }, "linux_amd64")).toBeUndefined();
    expect(parseAntigravityManifest({ ...ok, url: ok.url.replace("https://", "http://") }, "linux_amd64")).toBeUndefined();
    expect(parseAntigravityManifest(ok, "linux_arm64")).toBeUndefined();
    expect(parseAntigravityManifest({ ...ok, url: ok.url.replace("linux-x64/", "linux-arm/") }, "linux_amd64")).toBeUndefined();
    expect(parseAntigravityManifest({ ...ok, url: `${ok.url}?x=1` }, "linux_amd64")).toBeUndefined();
    expect(parseAntigravityManifest({ ...ok, version: "1.5" }, "linux_amd64")).toBeUndefined();
    expect(parseAntigravityManifest({ ...ok, sha512: "abc" }, "linux_amd64")).toBeUndefined();
    expect(parseAntigravityManifest(null, "linux_amd64")).toBeUndefined();
    expect(parseAntigravityManifest(ok, "darwin_arm64")).toBeUndefined();
  });

  it("every pinned cli-versions.json target passes the manifest URL check", () => {
    const file = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../cli-versions.json"), "utf8")) as CliVersionsFile;
    for (const target of Object.keys(file.antigravity.targets)) {
      const asset = pinnedAntigravityAsset(file, target);
      expect(asset, target).toBeDefined();
      expect(parseAntigravityManifest({ version: asset!.version, url: asset!.url, sha512: asset!.sha512 }, target), target).toEqual(asset);
    }
    expect(pinnedAntigravityAsset(file, "linux_amd64_musl")).toBeUndefined();
  });
});
