import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  hasListeningDescendantServer,
  hasLsofListeningPort,
  parseProcNetTcpListeners,
} from "../src/core/backgroundServers.js";
import { ProcessLedger } from "../src/core/processLedger.js";

describe("backgroundServers", () => {
  it("parses Linux /proc/net/tcp listeners and filters out non-LISTEN states and excluded ports", () => {
    // 0x0BB8 = 3000, 0x1435 = 5173, 0x1000 = 4096
    const sample = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000",
      "   1: 0100007F:1435 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 99999 1 0000",
      "   2: 00000000:1000 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 54321 1 0000",
    ].join("\n");

    const all = parseProcNetTcpListeners(sample);
    expect([...all]).toEqual(["12345", "54321"]);

    const filtered = parseProcNetTcpListeners(sample, new Set([4096]));
    expect([...filtered]).toEqual(["12345"]);
  });

  it("parses Darwin lsof listener output and honors candidatePids and excludePorts", () => {
    const sample = [
      "p101",
      "n127.0.0.1:4096",
      "p202",
      "n*:5173",
      "p303",
      "n[::1]:8080",
    ].join("\n");

    expect(hasLsofListeningPort(sample, new Set([101]), new Set([4096]))).toBe(false);
    expect(hasLsofListeningPort(sample, new Set([101, 202]), new Set([4096]))).toBe(true);
    expect(hasLsofListeningPort(sample, new Set([303]))).toBe(true);
    expect(hasLsofListeningPort(sample, new Set([404]))).toBe(false);
  });

  describe("live OS process tree detection", () => {
    let tmpDir: string;
    let ledger: ProcessLedger;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-bg-srv-test-"));
      ledger = await ProcessLedger.create({ stateDir: path.join(tmpDir, "state") });
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it("detects a child TCP dev server, honors excludePorts, and clears once the child exits", async () => {
      // Parent spawns a child listening on an ephemeral loopback port and prints its PID + port.
      const parentScript = [
        "const { spawn } = require('node:child_process');",
        "const childScript = \"const net = require('node:net'); const s = net.createServer(); s.listen(0, '127.0.0.1', () => { process.stdout.write(JSON.stringify({ pid: process.pid, port: s.address().port }) + '\\\\n'); }); setInterval(() => {}, 60000);\";",
        "const child = spawn(process.execPath, ['-e', childScript], { stdio: ['ignore', 'pipe', 'ignore'] });",
        "child.stdout.pipe(process.stdout);",
        "setInterval(() => {}, 60000);",
      ].join(" ");

      const handle = await ledger.spawn(process.execPath, ["-e", parentScript], {
        stdio: ["ignore", "pipe", "ignore"],
      });

      try {
        const info = await new Promise<{ pid: number; port: number }>((resolve, reject) => {
          let buf = "";
          handle.child.stdout?.setEncoding("utf8");
          handle.child.stdout?.on("data", (chunk: string) => {
            buf += chunk;
            const nl = buf.indexOf("\n");
            if (nl !== -1) {
              resolve(JSON.parse(buf.slice(0, nl)) as { pid: number; port: number });
            }
          });
          handle.child.once("error", reject);
        });

        expect(await hasListeningDescendantServer(handle.child.pid, handle.pgid)).toBe(true);
        expect(
          await hasListeningDescendantServer(handle.child.pid, handle.pgid, {
            excludePorts: new Set([info.port]),
          }),
        ).toBe(false);

        process.kill(info.pid, "SIGTERM");
        // Wait briefly for child exit to be observed by OS
        const deadline = Date.now() + 3_000;
        let stillListening = true;
        while (Date.now() < deadline) {
          stillListening = await hasListeningDescendantServer(handle.child.pid, handle.pgid);
          if (!stillListening) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(stillListening).toBe(false);
      } finally {
        await handle.stop();
      }
    });
  });
});
