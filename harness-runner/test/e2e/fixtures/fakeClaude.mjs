#!/usr/bin/env node
// Fake `claude` CLI for runner e2e tests. Speaks just enough of the stream-json protocol the
// Claude Agent SDK drives (`--output-format stream-json --input-format stream-json`):
//   - every stdin `control_request` gets a success `control_response`;
//   - every stdin `user` message gets `system/init` + an assistant message + a success `result`.
// Session id: the value after `--resume`, else a fresh UUID.
//
// Env contract:
//   FAKE_CLAUDE_LOG            optional JSONL file; appends {pid, event, t, turn} for
//                              event "start" | "exiting" | "exit".
//                              `turn` is true once the process received a user message.
//   FAKE_CLAUDE_EXIT_DELAY_MS  optional; on stdin EOF or SIGTERM wait this long before exiting
//                              (a CLI flushing its transcript). Logs "exiting" when it starts.
// Exits 3 if BETTERMOST_RUNNER_TOKEN leaked into its environment.
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

if (process.env.BETTERMOST_RUNNER_TOKEN) {
  process.stderr.write("fake claude: BETTERMOST_RUNNER_TOKEN leaked into child env\n");
  process.exit(3);
}

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("2.0.0 (Claude Code)\n");
  process.exit(0);
}

const resumeIdx = args.indexOf("--resume");
const sessionId = resumeIdx >= 0 && args[resumeIdx + 1] ? args[resumeIdx + 1] : randomUUID();
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 && args[modelIdx + 1] ? args[modelIdx + 1] : "claude-fake";
const startedAt = Date.now();
let sawTurn = false;
let exiting = false;

function log(event, extra = {}) {
  if (!process.env.FAKE_CLAUDE_LOG) return;
  appendFileSync(
    process.env.FAKE_CLAUDE_LOG,
    `${JSON.stringify({ pid: process.pid, event, t: Date.now(), turn: sawTurn, ...extra })}\n`,
  );
}
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

function exitNow(code = 0) {
  if (exiting) return;
  exiting = true;
  log("exit");
  process.exit(code);
}

// The real CLI exits on stdin EOF (end of a turn) or SIGTERM; both may take a while to flush.
function slowExit(reason) {
  const delay = Number(process.env.FAKE_CLAUDE_EXIT_DELAY_MS ?? 0);
  log("exiting", { reason });
  if (delay > 0) setTimeout(() => exitNow(0), delay);
  else exitNow(0);
}
process.on("SIGTERM", () => slowExit("SIGTERM"));

log("start", { startedAt });

function initResponse() {
  return {
    commands: [],
    agents: [],
    output_style: "default",
    available_output_styles: ["default"],
    models: [{ value: "default", displayName: "Default", description: "fake" }],
    account: { apiKeySource: "ANTHROPIC_API_KEY" },
  };
}

function handleUser() {
  if (!sawTurn) {
    sawTurn = true;
    log("start");
  }
  send({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    uuid: randomUUID(),
    cwd: process.cwd(),
    model,
    tools: [],
    mcp_servers: [],
    permissionMode: "default",
    apiKeySource: "ANTHROPIC_API_KEY",
    slash_commands: [],
    output_style: "default",
  });
  send({
    type: "assistant",
    session_id: sessionId,
    uuid: randomUUID(),
    parent_tool_use_id: null,
    message: {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    uuid: randomUUID(),
    result: "ok",
    duration_ms: Date.now() - startedAt,
    duration_api_ms: 1,
    num_turns: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "control_request") {
    const response = msg.request?.subtype === "initialize" ? initResponse() : {};
    send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response } });
  } else if (msg.type === "user") {
    handleUser();
  }
});
process.stdin.on("end", () => slowExit("stdin-eof"));
