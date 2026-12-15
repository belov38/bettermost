import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { toWireProviderInstance, type ProviderSnapshot } from "../src/core/driver.js";
import { ProcessLedger } from "../src/core/processLedger.js";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimitsSnapshot,
  makeUsageWindow,
  mergeUsageLimitsUpdate,
  remainingPercentFromUsed,
  resolveUsageLimitsAfterProbe,
  sortUsageWindows,
  USAGE_LIMITS_MAX_WINDOWS,
  USAGE_MESSAGE_MAX_RUNES,
  USAGE_WINDOW_FAMILY_MAX_RUNES,
  USAGE_WINDOW_ID_MAX_RUNES,
  USAGE_WINDOW_LABEL_MAX_RUNES,
  UsageLimitsCache,
} from "../src/core/usageLimits.js";
import { AntigravityDriver } from "../src/drivers/antigravity/antigravityDriver.js";
import {
  ANTIGRAVITY_USAGE_API_KEY_MESSAGE,
  ANTIGRAVITY_USAGE_SIGN_IN_MESSAGE,
  ANTIGRAVITY_USAGE_TEMP_DIR_NAME,
  ANTIGRAVITY_USAGE_TEMP_PREFIX,
  ANTIGRAVITY_USAGE_UPDATE_MESSAGE,
  isAntigravityUsageVersionSupported,
  parseAntigravityUsageOutput,
  probeAntigravityUsageLimits,
} from "../src/drivers/antigravity/usageLimits.js";
import { ClaudeDriver, type ClaudeQueryFn } from "../src/drivers/claude/claudeDriver.js";
import {
  CLAUDE_USAGE_API_KEY_MESSAGE,
  parseClaudeRateLimitEvent,
  parseClaudeUsageResponse,
} from "../src/drivers/claude/usageLimits.js";
import {
  CODEX_USAGE_API_KEY_MESSAGE,
  CODEX_USAGE_CHATGPT_SHARING_MESSAGE,
  codexAccountSupportsUsageLimits,
  parseCodexRateLimitsNotification,
  parseCodexRateLimitsResponse,
} from "../src/drivers/codex/usageLimits.js";
import { OpenCodeDriver } from "../src/drivers/opencode/opencodeDriver.js";
import {
  OPENCODE_USAGE_UNSUPPORTED_MESSAGE,
  parseOpenCodeV2UsageLimits,
} from "../src/drivers/opencode/usageLimits.js";

const CHECKED_AT = "2026-12-15T10:00:00.000Z";
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("core/usageLimits", () => {
  it("clamps percentages and computes matching remaining_percent", () => {
    expect(clampPercent(-5)).toBe(0);
    expect(clampPercent(150)).toBe(100);
    expect(clampPercent(Number.NaN)).toBe(0);
    expect(clampPercent(33.34)).toBe(33.3);
    expect(remainingPercentFromUsed(33.34)).toBe(66.7);
    expect(remainingPercentFromUsed(100)).toBe(0);
  });

  it("groups Antigravity windows by model family with Gemini before Claude and GPT", () => {
    const windows = [
      makeUsageWindow({ id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", modelFamily: "Claude and GPT", usedPercent: 10 }),
      makeUsageWindow({ id: "gemini-weekly", kind: "weekly", label: "Weekly", modelFamily: "Gemini", usedPercent: 25 }),
      makeUsageWindow({ id: "3p-5h", kind: "session", label: "Claude and GPT session", modelFamily: "Claude and GPT", usedPercent: 40 }),
      makeUsageWindow({ id: "gemini-5h", kind: "session", label: "Session", modelFamily: "Gemini", usedPercent: 60 }),
    ];
    const sorted = sortUsageWindows("antigravity", windows);
    expect(sorted.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
  });

  it("merges partial live updates while preserving prior resets_at and omitted windows", () => {
    const previous = makeUsageLimitsSnapshot({
      checkedAt: "2026-12-15T09:00:00.000Z",
      driverKind: "claude",
      windows: [
        makeUsageWindow({
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 20,
          resetsAt: "2026-12-15T14:00:00.000Z",
          windowDurationMins: 300,
        }),
        makeUsageWindow({
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 15,
          resetsAt: "2026-12-20T00:00:00.000Z",
          windowDurationMins: 10080,
        }),
      ],
    });

    const updated = mergeUsageLimitsUpdate({
      previous,
      checkedAt: CHECKED_AT,
      driverKind: "claude",
      windows: [
        makeUsageWindow({
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 45,
        }),
      ],
    });

    expect(updated?.checked_at).toBe(CHECKED_AT);
    expect(updated?.windows).toHaveLength(2);
    expect(updated?.windows[0]).toMatchObject({
      id: "five_hour",
      used_percent: 45,
      remaining_percent: 55,
      resets_at: "2026-12-15T14:00:00.000Z",
      window_duration_mins: 300,
    });
    expect(updated?.windows[1]).toMatchObject({
      id: "seven_day",
      used_percent: 15,
    });
  });

  it("retains last good bars on transient probe_failed and clears on unsupported/access_denied", () => {
    const good = makeUsageLimitsSnapshot({
      checkedAt: CHECKED_AT,
      windows: [makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 30 })],
    });
    const failed = makeUnavailableUsageLimits({ checkedAt: "2026-12-15T10:05:00.000Z", reason: "probe_failed" });
    const denied = makeUnavailableUsageLimits({ checkedAt: "2026-12-15T10:05:00.000Z", reason: "access_denied" });
    const unsupported = makeUnavailableUsageLimits({ checkedAt: "2026-12-15T10:05:00.000Z", reason: "unsupported" });

    expect(resolveUsageLimitsAfterProbe({ previous: good, probed: failed })).toBe(good);
    expect(resolveUsageLimitsAfterProbe({ previous: good, probed: denied })).toBe(denied);
    expect(resolveUsageLimitsAfterProbe({ previous: good, probed: unsupported })).toBe(unsupported);
  });

  it("caches and deduplicates probes within TTL and invalidates on key change or clear()", async () => {
    let nowMs = 1_000_000;
    const cache = new UsageLimitsCache({ ttlMs: 60_000, now: () => nowMs });
    let calls = 0;
    const probeFn = vi.fn(async () => {
      calls += 1;
      return makeUsageLimitsSnapshot({
        checkedAt: new Date(nowMs).toISOString(),
        windows: [makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: calls * 10 })],
      });
    });

    // Concurrent calls deduplicate
    const [r1, r2] = await Promise.all([
      cache.getOrProbe(probeFn, { key: "acct-1" }),
      cache.getOrProbe(probeFn, { key: "acct-1" }),
    ]);
    expect(calls).toBe(1);
    expect(r1?.windows[0]?.used_percent).toBe(10);
    expect(r2).toEqual(r1);

    // Within TTL returns cached without calling probeFn
    nowMs += 30_000;
    const r3 = await cache.getOrProbe(probeFn, { key: "acct-1" });
    expect(calls).toBe(1);
    expect(r3).toEqual(r1);

    // After TTL re-probes
    nowMs += 31_000;
    const r4 = await cache.getOrProbe(probeFn, { key: "acct-1" });
    expect(calls).toBe(2);
    expect(r4?.windows[0]?.used_percent).toBe(20);

    // Different key immediately invalidates
    const r5 = await cache.getOrProbe(probeFn, { key: "acct-2" });
    expect(calls).toBe(3);
    expect(r5?.windows[0]?.used_percent).toBe(30);

    // clear() forces fresh probe
    cache.clear();
    const r6 = await cache.getOrProbe(probeFn, { key: "acct-2" });
    expect(calls).toBe(4);
    expect(r6?.windows[0]?.used_percent).toBe(40);
  });

  it("enforces server-compatible bounds on window counts, string lengths, and invalid entries", () => {
    const oversizedWindows = Array.from({ length: USAGE_LIMITS_MAX_WINDOWS + 15 }, (_, idx) =>
      makeUsageWindow({
        id: `win_${idx}_${"x".repeat(USAGE_WINDOW_ID_MAX_RUNES + 20)}`,
        kind: "session",
        label: `Label ${idx} ${"y".repeat(USAGE_WINDOW_LABEL_MAX_RUNES + 20)}`,
        modelFamily: `Family ${"z".repeat(USAGE_WINDOW_FAMILY_MAX_RUNES + 20)}`,
        usedPercent: idx % 2 === 0 ? 150 : Number.NaN,
        resetsAt: "x".repeat(100),
        windowDurationMins: -5,
      }),
    );
    // Include an empty-id invalid entry that should be stripped.
    oversizedWindows.push(makeUsageWindow({ id: "   ", kind: "other", label: "bad", usedPercent: 10 }));

    const snap = makeUsageLimitsSnapshot({
      checkedAt: "t".repeat(100),
      windows: oversizedWindows,
    });
    expect(snap.windows).toHaveLength(USAGE_LIMITS_MAX_WINDOWS);
    expect(Array.from(snap.checked_at).length).toBeLessThanOrEqual(64);
    for (const w of snap.windows) {
      expect(w.id.length).toBeGreaterThan(0);
      expect(Array.from(w.id).length).toBeLessThanOrEqual(USAGE_WINDOW_ID_MAX_RUNES);
      expect(Array.from(w.label).length).toBeLessThanOrEqual(USAGE_WINDOW_LABEL_MAX_RUNES);
      expect(Array.from(w.model_family ?? "").length).toBeLessThanOrEqual(USAGE_WINDOW_FAMILY_MAX_RUNES);
      expect(w.resets_at).toBeUndefined();
      expect(w.window_duration_mins).toBeUndefined();
      expect(w.used_percent).toBeGreaterThanOrEqual(0);
      expect(w.used_percent).toBeLessThanOrEqual(100);
    }

    const unavail = makeUnavailableUsageLimits({
      checkedAt: CHECKED_AT,
      reason: "probe_failed",
      message: "m".repeat(USAGE_MESSAGE_MAX_RUNES + 50),
    });
    expect(Array.from(unavail.unavailable?.message ?? "").length).toBe(USAGE_MESSAGE_MAX_RUNES);
  });

  it("does not extend full-probe TTL on live updates, preserves mid-probe live updates, and isolates key changes", async () => {
    let nowMs = 1_000_000;
    const cache = new UsageLimitsCache({ ttlMs: 60_000, now: () => nowMs });

    // 1. applyLiveUpdate does not extend full-probe TTL.
    let probeCount = 0;
    await cache.getOrProbe(
      async () => {
        probeCount += 1;
        return makeUsageLimitsSnapshot({
          checkedAt: new Date(nowMs).toISOString(),
          windows: [
            makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 10 }),
            makeUsageWindow({ id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 5 }),
          ],
        });
      },
      { key: "acct-1" },
    );
    expect(probeCount).toBe(1);

    nowMs += 50_000;
    cache.applyLiveUpdate([
      makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 25 }),
    ]);
    expect(cache.peek()?.windows[0]?.used_percent).toBe(25);

    // 11s later => 61s since full probe, even though live update was 11s ago -> must re-probe!
    nowMs += 11_000;
    await cache.getOrProbe(
      async () => {
        probeCount += 1;
        return makeUsageLimitsSnapshot({
          checkedAt: new Date(nowMs).toISOString(),
          windows: [
            makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 30 }),
            makeUsageWindow({ id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 12 }),
          ],
        });
      },
      { key: "acct-1" },
    );
    expect(probeCount).toBe(2);

    // 2. Live update arriving mid-probe is preserved at probe completion.
    nowMs += 70_000;
    let resolveSlowProbe!: (v: ReturnType<typeof makeUsageLimitsSnapshot>) => void;
    const probeStartedAt = new Date(nowMs).toISOString();
    const midProbePromise = cache.getOrProbe(
      () =>
        new Promise((resolve) => {
          resolveSlowProbe = resolve;
        }),
      { key: "acct-1" },
    );
    // Live update arrives while probe is in flight with a newer timestamp.
    nowMs += 5_000;
    cache.applyLiveUpdate([
      makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 80 }),
    ]);
    resolveSlowProbe(
      makeUsageLimitsSnapshot({
        checkedAt: probeStartedAt,
        windows: [
          makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 40 }),
          makeUsageWindow({ id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 15 }),
        ],
      }),
    );
    const merged = await midProbePromise;
    expect(merged?.windows.find((w) => w.id === "primary")?.used_percent).toBe(80);
    expect(merged?.windows.find((w) => w.id === "secondary")?.used_percent).toBe(15);

    // 3. Different key does NOT join an in-flight probe and supersedes it.
    cache.clear();
    let resolveKeyA!: (v: ReturnType<typeof makeUsageLimitsSnapshot>) => void;
    const pA = cache.getOrProbe(
      () =>
        new Promise((resolve) => {
          resolveKeyA = resolve;
        }),
      { key: "key-a" },
    );
    const pB = cache.getOrProbe(
      async () =>
        makeUsageLimitsSnapshot({
          checkedAt: new Date(nowMs).toISOString(),
          windows: [makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 99 })],
        }),
      { key: "key-b" },
    );
    const resB = await pB;
    expect(resB?.windows[0]?.used_percent).toBe(99);
    resolveKeyA(
      makeUsageLimitsSnapshot({
        checkedAt: new Date(nowMs + 1_000).toISOString(),
        windows: [makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 1 })],
      }),
    );
    await pA;
    // Superseded key-a must not overwrite key-b in cache.
    expect(cache.peek()?.windows[0]?.used_percent).toBe(99);
  });

  it("includes usage_limits in toWireProviderInstance when present", () => {
    const usageLimits = makeUsageLimitsSnapshot({
      checkedAt: CHECKED_AT,
      windows: [makeUsageWindow({ id: "primary", kind: "session", label: "Session", usedPercent: 25 })],
    });
    const baseSnapshot: ProviderSnapshot = {
      driverKind: "codex",
      instanceKey: "default",
      displayName: "Codex",
      enabled: true,
      status: "ready",
      authStatus: "authenticated",
      capabilities: {
        supportsMultipleProviderThreadsPerSession: true,
        supportsSteer: true,
        supportsInterrupt: true,
        supportsPlanMode: true,
        supportsApprovals: true,
        supportsUserInput: true,
        supportsReasoning: true,
        supportsResume: true,
        supportsAttachments: false,
        runtimeModes: ["full-access"],
        interactionModes: ["default"],
      },
      models: [],
      usageLimits,
      updatedAt: 1700000000000,
    };

    const wire = toWireProviderInstance(baseSnapshot, "env1");
    expect(wire.usage_limits).toEqual(usageLimits);
  });
});

describe("drivers/antigravity/usageLimits", () => {
  it("parses agy usage --json output grouped by model family with plain labels", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.8, reset_time: "2026-12-22T00:00:00Z" },
                { id: "3p-5h", window: "5h", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
            {
              name: "Gemini models",
              buckets: [
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.72, reset_time: "2026-12-15T15:00:00Z" },
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-12-22T00:00:00Z" },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAntigravityUsageOutput(stdout, CHECKED_AT);
    expect(parsed.unavailable).toBeUndefined();
    expect(parsed.windows.map((w) => ({
      id: w.id,
      family: w.model_family,
      label: w.label,
      used: w.used_percent,
      remaining: w.remaining_percent,
      resetsAt: w.resets_at,
    }))).toEqual([
      {
        id: "gemini-5h",
        family: "Gemini",
        label: "Session",
        used: 28,
        remaining: 72,
        resetsAt: "2026-12-15T15:00:00.000Z",
      },
      {
        id: "gemini-weekly",
        family: "Gemini",
        label: "Weekly",
        used: 10,
        remaining: 90,
        resetsAt: "2026-12-22T00:00:00.000Z",
      },
      {
        id: "3p-5h",
        family: "Claude and GPT",
        label: "Claude and GPT session",
        used: 50,
        remaining: 50,
        resetsAt: undefined,
      },
      {
        id: "3p-weekly",
        family: "Claude and GPT",
        label: "Claude and GPT weekly",
        used: 20,
        remaining: 80,
        resetsAt: "2026-12-22T00:00:00.000Z",
      },
    ]);
  });

  it("ignores inherited prototype keys on window names cleanly", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini models",
              buckets: [
                { id: "gemini-proto", window: "constructor", remaining_fraction: 0.5 },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAntigravityUsageOutput(stdout, CHECKED_AT);
    expect(parsed.windows).toHaveLength(1);
    expect(parsed.windows[0]).toMatchObject({
      id: "gemini-proto",
      kind: "other",
      label: "Gemini quota",
    });
  });

  it("reclaims stale orphaned temp OAuth probe profiles inside geminiHome", async () => {
    const geminiHome = await makeTempDir("agy-usage-stale-");
    const acpDir = path.join(geminiHome, "antigravity-acp");
    await fs.mkdir(acpDir, { recursive: true });
    await fs.writeFile(path.join(acpDir, "antigravity-oauth-token"), '{"access_token":"tok"}');

    const tmpRoot = path.join(geminiHome, ANTIGRAVITY_USAGE_TEMP_DIR_NAME);
    const staleDir = path.join(tmpRoot, `${ANTIGRAVITY_USAGE_TEMP_PREFIX}crashed123`);
    await fs.mkdir(staleDir, { recursive: true });
    await fs.writeFile(path.join(staleDir, "leftover-token"), "secret");
    // Backdate mtime to simulate a previously killed runner's orphaned temp dir.
    const oldTime = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(staleDir, oldTime, oldTime);

    let probeHomeUsed = "";
    await probeAntigravityUsageLimits({
      executable: "agy",
      version: "1.5.30",
      geminiHome,
      execFn: async (_exe, _args, opts) => {
        probeHomeUsed = opts.cwd;
        return {
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini models",
                    buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.8 }],
                  },
                ],
              },
            },
          }),
          stderr: "",
        };
      },
    });

    expect(probeHomeUsed.startsWith(tmpRoot)).toBe(true);
    await expect(fs.access(staleDir)).rejects.toThrow();
    await expect(fs.access(probeHomeUsed)).rejects.toThrow();
  });

  it("checks minimum version 1.5.22 for agy usage", () => {
    expect(isAntigravityUsageVersionSupported("1.5.21")).toBe(false);
    expect(isAntigravityUsageVersionSupported("1.5.22")).toBe(true);
    expect(isAntigravityUsageVersionSupported("1.6.0")).toBe(true);
    expect(isAntigravityUsageVersionSupported(undefined)).toBe(true);
  });

  it("skips spawning for API keys, old CLI versions, and missing OAuth tokens", async () => {
    const geminiHome = await makeTempDir("agy-usage-skip-");
    const execFn = vi.fn();

    const apiKeyRes = await probeAntigravityUsageLimits({
      executable: "agy",
      version: "1.5.30",
      geminiHome,
      auth: { method: "gemini-api-key", apiKey: "test-key" },
      execFn,
    });
    expect(apiKeyRes.unavailable).toEqual({
      reason: "unsupported",
      message: ANTIGRAVITY_USAGE_API_KEY_MESSAGE,
    });
    expect(execFn).not.toHaveBeenCalled();

    const oldVerRes = await probeAntigravityUsageLimits({
      executable: "agy",
      version: "1.5.10",
      geminiHome,
      execFn,
    });
    expect(oldVerRes.unavailable).toEqual({
      reason: "unsupported",
      message: ANTIGRAVITY_USAGE_UPDATE_MESSAGE,
    });
    expect(execFn).not.toHaveBeenCalled();

    const noTokenRes = await probeAntigravityUsageLimits({
      executable: "agy",
      version: "1.5.30",
      geminiHome,
      execFn,
    });
    expect(noTokenRes.unavailable).toEqual({
      reason: "access_denied",
      message: ANTIGRAVITY_USAGE_SIGN_IN_MESSAGE,
    });
    expect(execFn).not.toHaveBeenCalled();
  });

  it("copies managed OAuth token into an isolated temp HOME and maps access_denied / success", async () => {
    const geminiHome = await makeTempDir("agy-usage-run-");
    const acpDir = path.join(geminiHome, "antigravity-acp");
    await fs.mkdir(acpDir, { recursive: true });
    await fs.writeFile(path.join(acpDir, "antigravity-oauth-token"), '{"access_token":"tok"}');

    let observedTokenExists = false;
    const execFn = vi.fn(async (_exe, args, opts) => {
      expect(args).toEqual(["usage", "--json"]);
      const copied = path.join(opts.env.HOME!, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      observedTokenExists = (await fs.readFile(copied, "utf8")) === '{"access_token":"tok"}';
      return {
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini models",
                  buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.6 }],
                },
              ],
            },
          },
        }),
        stderr: "",
      };
    });

    const okRes = await probeAntigravityUsageLimits({
      executable: "agy",
      version: "1.5.30",
      geminiHome,
      execFn,
    });
    expect(observedTokenExists).toBe(true);
    expect(okRes.windows).toHaveLength(1);
    expect(okRes.windows[0]?.used_percent).toBe(40);
    expect(okRes.windows[0]?.remaining_percent).toBe(60);

    const deniedRes = await probeAntigravityUsageLimits({
      executable: "agy",
      version: "1.5.30",
      geminiHome,
      execFn: async () => {
        const err = new Error("Command failed") as Error & { stderr?: string };
        err.stderr = "Please sign in first";
        throw err;
      },
    });
    expect(deniedRes.unavailable).toEqual({
      reason: "access_denied",
      message: ANTIGRAVITY_USAGE_SIGN_IN_MESSAGE,
    });
  });

  it("AntigravityDriver skips re-probing usage after access_denied until refreshAfterAuthChange", async () => {
    const dir = await makeTempDir("agy-driver-denied-");
    const stateDir = path.join(dir, "state");
    const workspaceRoot = path.join(dir, "ws");
    await fs.mkdir(workspaceRoot, { recursive: true });
    const geminiHome = path.join(stateDir, "antigravity", "gemini");
    const acpDir = path.join(geminiHome, "antigravity-acp");
    await fs.mkdir(acpDir, { recursive: true });
    await fs.writeFile(path.join(acpDir, "antigravity-oauth-token"), '{"access_token":"tok"}');

    const fakeAgy = path.join(dir, "fake-agy.mjs");
    await fs.writeFile(
      fakeAgy,
      `#!/usr/bin/env node
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.30" }, agentCapabilities: {} }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "s1", configOptions: [] }
    }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );

    const processLedger = await ProcessLedger.create({ stateDir });
    const usageExecFn = vi.fn(async () => {
      const err = new Error("denied") as Error & { stderr?: string };
      err.stderr = "Access denied: please sign in";
      throw err;
    });

    const driver = new AntigravityDriver({
      binaryPath: fakeAgy,
      stateDir,
      workspaceRoot,
      processLedger,
      usageLimitsCacheTtlMs: 0,
      usageExecFn,
    });

    try {
      const first = await driver.probe();
      expect(first.authStatus).toBe("authenticated");
      expect(first.usageLimits?.unavailable?.reason).toBe("access_denied");
      expect(usageExecFn).toHaveBeenCalledTimes(1);

      // Even with TTL=0, access_denied suppresses re-probing until auth changes
      const second = await driver.probe();
      expect(second.usageLimits?.unavailable?.reason).toBe("access_denied");
      expect(usageExecFn).toHaveBeenCalledTimes(1);

      // After auth change, re-probing is allowed again
      await driver.refreshAfterAuthChange();
      await driver.probe();
      expect(usageExecFn).toHaveBeenCalledTimes(2);
    } finally {
      await driver.shutdown();
    }
  });
});

describe("drivers/codex/usageLimits", () => {
  it("distinguishes subscription accounts from API keys and ChatGPT sharing", () => {
    expect(codexAccountSupportsUsageLimits({ account: { type: "chatgpt" } })).toEqual({ supported: true });
    expect(codexAccountSupportsUsageLimits({ account: { type: "apiKey" } })).toEqual({
      supported: false,
      message: CODEX_USAGE_API_KEY_MESSAGE,
    });
    expect(codexAccountSupportsUsageLimits({ account: { type: "chatgpt", subscriptionSharing: true } })).toEqual({
      supported: false,
      message: CODEX_USAGE_CHATGPT_SHARING_MESSAGE,
    });
  });

  it("parses primary/secondary, monthly plan fallbacks, and individualLimit", () => {
    const paid = parseCodexRateLimitsResponse(
      {
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            planType: "plus",
            primary: { usedPercent: 32, resetsAt: 1797336000, windowDurationMins: 300 },
            secondary: { usedPercent: 18, resetsAt: 1797940800, windowDurationMins: 10080 },
            individualLimit: { remainingPercent: 75, resetsAt: 1798761600 },
          },
        },
      },
      CHECKED_AT,
    );

    expect(paid.windows.map((w) => ({ id: w.id, kind: w.kind, label: w.label, used: w.used_percent, rem: w.remaining_percent }))).toEqual([
      { id: "primary", kind: "session", label: "Session", used: 32, rem: 68 },
      { id: "secondary", kind: "weekly", label: "Weekly", used: 18, rem: 82 },
      { id: "individual", kind: "monthly", label: "Monthly credit limit", used: 25, rem: 75 },
    ]);

    const freePlan = parseCodexRateLimitsResponse(
      {
        rateLimits: {
          planType: "free",
          primary: { usedPercent: 50 },
        },
      },
      CHECKED_AT,
    );
    expect(freePlan.windows[0]).toMatchObject({
      id: "primary",
      kind: "monthly",
      label: "Monthly",
      used_percent: 50,
      remaining_percent: 50,
    });

    // Model-specific snapshots must not overwrite main Codex allowance
    const modelScoped = parseCodexRateLimitsNotification({
      rateLimits: { limitId: "codex_other_model", primary: { usedPercent: 99 } },
    });
    expect(modelScoped).toEqual([]);
  });
});

describe("drivers/claude/usageLimits", () => {
  it("parses Claude get_usage response including five_hour, seven_day, model_scoped, and spend", () => {
    const { limits, names } = parseClaudeUsageResponse(
      {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 42, resets_at: "2026-12-15T15:00:00Z" },
          seven_day: { utilization: 17, resets_at: "2026-12-20T00:00:00Z" },
          model_scoped: [
            { display_name: "Sonnet weekly", utilization: 65, resets_at: "2026-12-20T00:00:00Z" },
          ],
          spend: {
            enabled: true,
            used: { amount_minor: 2500, currency: "USD", exponent: 2 },
            limit: { amount_minor: 10000, currency: "USD", exponent: 2 },
          },
          extra_usage: { is_enabled: true, monthly_limit: 0 },
        },
      },
      CHECKED_AT,
    );

    expect(names.displayNames).toEqual(["Sonnet weekly"]);
    expect(limits.zero_spend_cap).toBe(true);
    expect(limits.windows.map((w) => ({ id: w.id, label: w.label, used: w.used_percent, rem: w.remaining_percent }))).toEqual([
      { id: "five_hour", label: "Session", used: 42, rem: 58 },
      { id: "seven_day", label: "Weekly", used: 17, rem: 83 },
      { id: "seven_day_sonnet_weekly", label: "Sonnet weekly", used: 65, rem: 35 },
      { id: "monthly_spend", label: "Monthly spend", used: 25, rem: 75 },
    ]);

    const unsupported = parseClaudeUsageResponse({ rate_limits_available: false }, CHECKED_AT);
    expect(unsupported.limits.unavailable).toEqual({
      reason: "unsupported",
      message: CLAUDE_USAGE_API_KEY_MESSAGE,
    });
  });

  it("maps streaming rate_limit_event utilization (0-1) and refuses ambiguous overage/prototype keys", () => {
    const session = parseClaudeRateLimitEvent({
      rateLimitType: "five_hour",
      utilization: 0.73,
      resetsAt: 1797336000,
    });
    expect(session).toHaveLength(1);
    expect(session[0]).toMatchObject({
      id: "five_hour",
      kind: "session",
      label: "Session",
      used_percent: 73,
      remaining_percent: 27,
    });

    // Inherited prototype property must not match WINDOW_SPECS.
    expect(
      parseClaudeRateLimitEvent({ rateLimitType: "constructor", utilization: 0.5 }),
    ).toEqual([]);

    // Do not attach seven_day_overage_included to model_scoped[0] by position when event omits model.
    expect(
      parseClaudeRateLimitEvent(
        { rateLimitType: "seven_day_overage_included", utilization: 0.5 },
        { displayNames: ["Sonnet weekly", "Opus weekly"] },
      ),
    ).toEqual([]);

    // Map seven_day_overage_included when the event identifies the model.
    const overage = parseClaudeRateLimitEvent(
      { rateLimitType: "seven_day_overage_included", model: "claude-opus-4-5", utilization: 0.5 },
      { displayNames: ["Sonnet weekly", "Opus weekly"] },
    );
    expect(overage).toHaveLength(1);
    expect(overage[0]).toMatchObject({
      id: "seven_day_opus_weekly",
      label: "Opus weekly",
      used_percent: 50,
    });
  });

  it("ClaudeDriver probes usage from SDK handle and preserves models when usage fails", async () => {
    const dir = await makeTempDir("claude-usage-probe-");
    const queryFn: ClaudeQueryFn = () => ({
      initializationResult: async () => ({
        models: [{ value: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5" }],
        account: { email: "dev@example.com", subscriptionType: "max" },
      }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 35, resets_at: "2026-12-15T15:00:00Z" },
        },
      }),
      interrupt: async () => {},
      close: () => {},
      async *[Symbol.asyncIterator]() {
        // idle
      },
    });

    const driver = new ClaudeDriver({
      workspaceRoot: dir,
      claudeConfigDir: path.join(dir, ".claude"),
      probeCliVersionFn: async () => "2.1.0",
      queryFn,
    });

    const snap = await driver.probe();
    expect(snap.status).toBe("ready");
    expect(snap.models).toHaveLength(1);
    expect(snap.usageLimits?.windows).toHaveLength(1);
    expect(snap.usageLimits?.windows[0]).toMatchObject({
      id: "five_hour",
      label: "Session",
      used_percent: 35,
      remaining_percent: 65,
    });

    // Failure path: init returns valid models while usage probe rejects.
    const failingDriver = new ClaudeDriver({
      workspaceRoot: dir,
      claudeConfigDir: path.join(dir, ".claude"),
      probeCliVersionFn: async () => "2.1.0",
      queryFn: () => ({
        initializationResult: async () => ({
          models: [{ value: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5" }],
          account: { email: "dev@example.com", subscriptionType: "max" },
        }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          throw new Error("usage endpoint unavailable");
        },
        interrupt: async () => {},
        close: () => {},
        async *[Symbol.asyncIterator]() {
          // idle
        },
      }),
    });

    const failedSnap = await failingDriver.probe();
    expect(failedSnap.status).toBe("ready");
    expect(failedSnap.models).toHaveLength(1);
    expect(failedSnap.usageLimits?.windows).toEqual([]);
    expect(failedSnap.usageLimits?.unavailable?.reason).toBe("probe_failed");
  });
});

describe("drivers/opencode/usageLimits", () => {
  it("parses OpenCode v2 Go + Console budgets and reports unsupported when data is null", () => {
    const nullRes = parseOpenCodeV2UsageLimits({ data: null }, CHECKED_AT);
    expect(nullRes.unavailable).toEqual({
      reason: "unsupported",
      message: OPENCODE_USAGE_UNSUPPORTED_MESSAGE,
    });

    const goRes = parseOpenCodeV2UsageLimits(
      {
        data: {
          workspace: { id: "ws_1", name: "Team" },
          go: {
            rolling: { percent: 22, limited: false, resetsAt: 1797336000000 },
            weekly: { percent: 40, limited: false, resetsAt: 1797940800000 },
            monthly: { percent: 100, limited: true, resetsAt: 1798761600000 },
          },
          budgets: [
            {
              id: "b1",
              limit: 100,
              spent: 45,
              scope: "combined",
              per: "set",
              coverage: "all",
              models: [],
              shared: true,
              resetsAt: 1798761600000,
            },
          ],
        },
      },
      CHECKED_AT,
    );

    expect(goRes.windows.map((w) => ({ id: w.id, label: w.label, used: w.used_percent }))).toEqual([
      { id: "go_rolling", label: "Go session", used: 22 },
      { id: "go_weekly", label: "Go weekly", used: 40 },
      { id: "go_monthly", label: "Go monthly", used: 100 },
      { id: "budget_b1", label: "Shared Console budget for all spend", used: 45 },
    ]);
  });

  it("OpenCodeDriver reports unsupported cleanly on v1 servers and returns windows on v2 servers", async () => {
    const dir = await makeTempDir("opencode-usage-probe-");
    const stateDir = path.join(dir, "state");
    const processLedger = await ProcessLedger.create({ stateDir });

    let mode: "v1" | "v2" = "v1";
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (mode === "v1") {
        if (req.url?.startsWith("/global/health")) {
          res.end(JSON.stringify({ healthy: true, version: "1.4.0" }));
          return;
        }
        if (req.url?.startsWith("/provider")) {
          res.end(JSON.stringify({
            all: [{ id: "openai", name: "OpenAI", models: { "gpt-5": { id: "gpt-5", name: "GPT-5" } } }],
            connected: ["openai"],
          }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }

      if (req.url?.startsWith("/api/info")) {
        res.end(JSON.stringify({ version: "2.0.0" }));
        return;
      }
      if (req.url?.startsWith("/api/model")) {
        res.end(JSON.stringify({
          data: [{ id: "opencode-go/claude", providerID: "opencode-go", modelID: "claude", name: "Claude" }],
        }));
        return;
      }
      if (req.url?.startsWith("/api/experimental/usage/limits")) {
        res.end(JSON.stringify({
          data: {
            go: {
              rolling: { percent: 15, limited: false, resetsAt: 1797336000000 },
            },
            budgets: [],
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const serverUrl = `http://127.0.0.1:${port}`;

    try {
      const driverV1 = new OpenCodeDriver({
        workspaceRoot: dir,
        processLedger,
        serverUrl,
      });
      const snapV1 = await driverV1.probe();
      expect(snapV1.authStatus).toBe("authenticated");
      expect(snapV1.usageLimits?.unavailable).toEqual({
        reason: "unsupported",
        message: OPENCODE_USAGE_UNSUPPORTED_MESSAGE,
      });
      await driverV1.shutdown();

      mode = "v2";
      const driverV2 = new OpenCodeDriver({
        workspaceRoot: dir,
        processLedger,
        serverUrl,
      });
      const snapV2 = await driverV2.probe();
      expect(snapV2.authStatus).toBe("authenticated");
      expect(snapV2.usageLimits?.windows).toHaveLength(1);
      expect(snapV2.usageLimits?.windows[0]).toMatchObject({
        id: "go_rolling",
        label: "Go session",
        used_percent: 15,
        remaining_percent: 85,
      });
      await driverV2.shutdown();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
