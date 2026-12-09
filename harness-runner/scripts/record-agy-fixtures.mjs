#!/usr/bin/env node
// Dev tool (not run in CI): records real `agy acp` wire traffic that does not need a signed-in
// account into test/fixtures/antigravity/. Usage: node scripts/record-agy-fixtures.mjs /path/to/agy
// prompt-turn.jsonl and permission.jsonl are hand-maintained synthetic fixtures; this script does not regenerate them.
// Always uses a fresh temp GEMINI_HOME so no real profile or credentials are touched.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const agy = process.argv[2];
if (!agy) {
  console.error("usage: record-agy-fixtures.mjs <path-to-agy>");
  process.exit(2);
}
const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures", "antigravity");
mkdirSync(outDir, { recursive: true });
const realHome = process.env.HOME ?? "\0";
const home = mkdtempSync(join(tmpdir(), "agy-fixture-"));
const realHomeDir = realpathSync(home);
const repo = join(home, "repo");
mkdirSync(repo);
const ALLOWED_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "TMPDIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];
const env = {
  ...Object.fromEntries(
    ALLOWED_ENV_KEYS.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]),
  ),
  // Fresh HOME + allowlisted env: never inherit developer credentials (GEMINI_API_KEY, ADC, keychain).
  HOME: home,
  GEMINI_HOME: join(home, "gemini"),
  AGY_ACP_FORCE_FILE_STORAGE: "1",
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  PYTHONUNBUFFERED: "1",
  ELECTRON_RUN_AS_NODE: "1",
  SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
};
const baseArgs = ["acp", "--gemini-dir", env.GEMINI_HOME, "--app-data-dir", "antigravity-acp"];

function scrub(text) {
  return text
    .split(realHomeDir).join("/home/runner/work")
    .split(home).join("/home/runner/work")
    .replaceAll(realHome, "/home/runner")
    .replace(/ya29\.[\w.-]+/g, "ya29.REDACTED")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "user@example.com");
}

function rpc(requests, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const child = spawn(agy, baseArgs, { env, cwd: repo, stdio: ["pipe", "pipe", "pipe"] });
    const log = [];
    const pending = [...requests];
    let buf = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const send = () => {
      const next = pending.shift();
      if (!next) return child.stdin.end();
      log.push({ dir: "out", msg: next });
      child.stdin.write(JSON.stringify(next) + "\n");
    };
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        log.push({ dir: "in", msg });
        if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) send();
      }
    });
    child.on("close", () => { clearTimeout(timer); resolve(log); });
    send();
  });
}

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "bettermost-runner", version: "0.0.0" } } };
const sessionNew = { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: repo, mcpServers: [] } };

const authenticate = { jsonrpc: "2.0", id: 3, method: "authenticate", params: { methodId: "oauth-personal" } };

const log = await rpc([init, sessionNew, authenticate]);
const byId = (id) => log.filter((e) => e.msg.id === id);
const write = (name, value) => writeFileSync(join(outDir, name), scrub(JSON.stringify(value, null, 2)) + "\n");
write("initialize.json", byId(1));
write("session-new.json", byId(2));
write("authenticate.json", byId(3));

// --login: capture stdout until the auth link line, note whether it keeps waiting, then kill.
await new Promise((resolve) => {
  const child = spawn(agy, [...baseArgs, "--login"], { env, cwd: repo, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let exited = false;
  child.on("close", () => { exited = true; });
  const finish = () => {
    clearTimeout(timer);
    setTimeout(() => {
      const waiting = !exited;
      child.kill("SIGKILL");
      writeFileSync(join(outDir, "login-stdout.txt"), scrub(out) + `\n# still running after auth line (waiting on stdin): ${waiting}\n`);
      resolve();
    }, 3000);
  };
  const timer = setTimeout(finish, 30000);
  child.stdout.on("data", (d) => {
    out += d;
    if (/accounts\.google\.com\/\S*state=\S+/.test(out)) { child.stdout.removeAllListeners("data"); finish(); }
  });
});
console.log("wrote fixtures to", outDir);
