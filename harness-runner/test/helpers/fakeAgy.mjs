#!/usr/bin/env node
// Fake `agy acp`: an ACP agent over stdio (newline-delimited JSON-RPC) driven by recorded fixtures.
//
// Env contract:
//   FAKE_AGY_INIT       path to a fixture file (JSON array or JSONL of {dir,msg}); required for `initialize`.
//   FAKE_AGY_RESPONSES  optional, path.delimiter-separated extra fixture files (e.g. session-new.json).
//                       Request/response pairs: for each incoming request, reply with the recorded "in"
//                       response whose "out" request has the same method, with the request id swapped in.
//   FAKE_AGY_SCRIPT     optional fixture file replayed in order: after each incoming message that matches
//                       the next "out" entry (by method, or any response), the following "in" entries are
//                       sent (responses get the request id; agent->client requests keep their own id).
//   FAKE_AGY_STDERR     optional text written to stderr (line-wise) at startup.
//   FAKE_AGY_STDOUT_PRELUDE optional text written to stdout verbatim before anything else.
//   FAKE_AGY_EXIT_AFTER_MS optional; exit(0) after this many ms.
//   FAKE_AGY_LOG        optional file path; every received JSON-RPC message is appended as JSONL.
//   FAKE_AGY_CURSOR_FILE optional file path; persists the FAKE_AGY_SCRIPT position so a restarted
//                       agent process continues the script instead of replaying it.
// Fixture lines without `msg` (such as a `_comment` line) are skipped.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { delimiter } from "node:path";

function load(file) {
  const text = readFileSync(file, "utf8").trim();
  let entries;
  if (text.startsWith("[")) entries = JSON.parse(text);
  else entries = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  return entries.filter((e) => e && e.msg);
}
const isResponse = (m) => m.method === undefined && (m.result !== undefined || m.error !== undefined);
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

const byMethod = new Map();
for (const file of [process.env.FAKE_AGY_INIT, ...(process.env.FAKE_AGY_RESPONSES ?? "").split(delimiter)]) {
  if (!file) continue;
  const entries = load(file);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.dir === "out" && e.msg.method && entries[i + 1]?.dir === "in" && isResponse(entries[i + 1].msg)) {
      byMethod.set(e.msg.method, entries[i + 1].msg);
    }
  }
}
const script = process.env.FAKE_AGY_SCRIPT ? load(process.env.FAKE_AGY_SCRIPT) : [];
const idMap = new Map();
const cursorFile = process.env.FAKE_AGY_CURSOR_FILE;
let cursor = 0;
if (cursorFile) {
  try { cursor = Number(readFileSync(cursorFile, "utf8")) || 0; } catch { cursor = 0; }
}

if (process.env.FAKE_AGY_STDOUT_PRELUDE) process.stdout.write(process.env.FAKE_AGY_STDOUT_PRELUDE);
if (process.env.FAKE_AGY_STDERR) process.stderr.write(`${process.env.FAKE_AGY_STDERR}\n`);
if (process.env.FAKE_AGY_EXIT_AFTER_MS) setTimeout(() => process.exit(0), Number(process.env.FAKE_AGY_EXIT_AFTER_MS));

function handleScript(msg) {
  for (let i = cursor; i < script.length; i++) {
    const e = script[i];
    if (e.dir !== "out") continue;
    const matches = msg.method ? e.msg.method === msg.method : isResponse(e.msg) && isResponse(msg);
    if (!matches) return false;
    if (e.msg.id !== undefined && msg.id !== undefined) idMap.set(e.msg.id, msg.id);
    let j = i + 1;
    for (; j < script.length && script[j].dir === "in"; j++) {
      const out = structuredClone(script[j].msg);
      if (isResponse(out)) {
        if (out.id !== undefined && idMap.has(out.id)) out.id = idMap.get(out.id);
        else if (msg.id !== undefined) out.id = msg.id;
      }
      send(out);
    }
    cursor = j;
    if (cursorFile) writeFileSync(cursorFile, String(cursor));
    return true;
  }
  return false;
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(msg)}\n`);
  if (handleScript(msg)) return;
  if (msg.method && msg.id !== undefined) {
    const recorded = byMethod.get(msg.method);
    if (recorded) send({ ...structuredClone(recorded), id: msg.id });
    else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `fake agy: no recording for ${msg.method}` } });
  }
});
process.stdin.on("end", () => process.exit(0));
