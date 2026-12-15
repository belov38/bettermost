#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as readline from "node:readline";

// Mock `codex` CLI supporting:
// - `--version`
// - `exec ...` (for generateTitle)
// - `app-server` (bidirectional NDJSON JSON-RPC 2.0 over stdio)

const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.99.0-mock\n");
  process.exit(0);
}

if (args[0] === "exec") {
  // Real `codex exec` reads prompt from stdin until EOF.
  let stdinData = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    stdinData += chunk;
  });
  process.stdin.on("end", () => {
    if (process.env.MOCK_CODEX_EXEC_FAIL === "1") {
      process.stderr.write("exec failed\n");
      process.exit(1);
    }
    if (stdinData.trim().length === 0) {
      process.stderr.write("missing prompt on stdin\n");
      process.exit(2);
    }
    process.stdout.write("Fix OAuth Redirect Bug\n");
    process.exit(0);
  });
  process.stdin.resume();
} else if (args[0] !== "app-server") {
  process.stderr.write(`Unexpected codex args: ${args.join(" ")}\n`);
  process.exit(2);
} else {
runAppServer();
}

function runAppServer() {
if (process.env.MOCK_CODEX_PID_LOG) {
  fs.appendFileSync(process.env.MOCK_CODEX_PID_LOG, `${process.pid}\n`, "utf8");
}

const stateFile = process.env.MOCK_CODEX_STATE_FILE;
const delayedClose = process.env.MOCK_CODEX_DELAYED_CLOSE === "1";

const rl = readline.createInterface({ input: process.stdin });
let initialized = false;
let threadSeq = 0;
let turnSeq = 0;
let serverReqSeq = 0;

const knownThreads = new Set();
const closingThreads = new Set();
if (stateFile && fs.existsSync(stateFile)) {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (Array.isArray(saved.knownThreads)) {
      for (const id of saved.knownThreads) knownThreads.add(id);
    }
    if (typeof saved.threadSeq === "number") {
      threadSeq = saved.threadSeq;
    }
  } catch {
    // ignore corrupt mock state
  }
}
function persistState() {
  if (!stateFile) return;
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ knownThreads: [...knownThreads], threadSeq }),
    "utf8",
  );
}
const threadConfigs = new Map();
const pendingServerRequests = new Map();
const activeTurns = new Map();

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendServerRequest(method, params) {
  const id = `srv_${++serverReqSeq}`;
  return new Promise((resolve, reject) => {
    pendingServerRequests.set(String(id), { resolve, reject });
    send({ id, method, params });
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Response from client to one of our Server->Client requests
  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingServerRequests.get(String(msg.id));
    if (waiter) {
      pendingServerRequests.delete(String(msg.id));
      if (msg.error) {
        waiter.reject(new Error(msg.error.message || "client error"));
      } else {
        waiter.resolve(msg.result);
      }
    }
    return;
  }

  // Notification from client
  if (msg.id === undefined && msg.method) {
    if (msg.method === "initialized") {
      initialized = true;
    }
    return;
  }

  // Request from client
  const { id, method, params = {} } = msg;

  switch (method) {
    case "initialize": {
      if (process.env.BETTERMOST_RUNNER_TOKEN) {
        send({
          id,
          error: { code: -32099, message: "SECURITY VIOLATION: BETTERMOST_RUNNER_TOKEN leaked into child process!" },
        });
        return;
      }
      send({
        id,
        result: {
          userAgent: "codex-app-server/0.99.0-mock (test)",
          capabilities: { experimentalApi: Boolean(params?.capabilities?.experimentalApi) },
        },
      });
      return;
    }

    case "account/read": {
      if (process.env.MOCK_CODEX_UNAUTH === "1") {
        send({ id, result: { account: null, requiresOpenaiAuth: true } });
      } else {
        send({ id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: false } });
      }
      return;
    }

    case "model/list": {
      if (!params.cursor) {
        send({
          id,
          result: {
            data: [
              {
                model: "gpt-5-codex",
                displayName: "GPT-5 Codex",
                isDefault: true,
                contextWindow: 200000,
                supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
                defaultReasoningEffort: "medium",
              },
            ],
            nextCursor: "page2",
          },
        });
      } else {
        send({
          id,
          result: {
            data: [
              {
                model: "gpt-5-mini",
                displayName: "GPT-5 Mini",
                isDefault: false,
                contextWindow: 128000,
                supportedReasoningEfforts: [],
              },
            ],
            nextCursor: null,
          },
        });
      }
      return;
    }

    case "thread/start": {
      const threadId = `codex_th_${++threadSeq}`;
      knownThreads.add(threadId);
      persistState();
      if (params.config) {
        threadConfigs.set(threadId, params.config);
      } else {
        threadConfigs.delete(threadId);
      }
      send({
        id,
        result: {
          thread: { id: threadId, createdAt: 1733270000, updatedAt: 1733270000 },
        },
      });
      return;
    }

    case "thread/resume": {
      if (params.threadId === "method_not_found_thread") {
        send({
          id,
          error: { code: -32601, message: "Method not found" },
        });
        return;
      }
      if (params.threadId === "transient_rate_limit_thread") {
        send({
          id,
          error: { code: -32029, message: "Rate limit exceeded, retry later" },
        });
        return;
      }
      if (closingThreads.has(params.threadId)) {
        send({
          id,
          error: { code: -32000, message: `thread ${params.threadId} is closing` },
        });
        return;
      }
      if (!knownThreads.has(params.threadId)) {
        send({
          id,
          error: { code: -32004, message: `Thread ${params.threadId} not found` },
        });
        return;
      }
      if (params.config) {
        threadConfigs.set(params.threadId, params.config);
      }
      send({
        id,
        result: {
          thread: { id: params.threadId, createdAt: 1733270000, updatedAt: 1733270001 },
        },
      });
      return;
    }

    case "thread/inject_items": {
      if (process.env.MOCK_CODEX_NO_INJECT === "1") {
        send({
          id,
          error: { code: -32601, message: "Method not found: thread/inject_items" },
        });
        return;
      }
      send({ id, result: { injectedCount: Array.isArray(params.items) ? params.items.length : 0 } });
      return;
    }

    case "thread/unsubscribe": {
      if (delayedClose && knownThreads.has(params.threadId)) {
        const tid = params.threadId;
        closingThreads.add(tid);
        send({ id, result: { status: "unsubscribed" } });
        setTimeout(() => {
          closingThreads.delete(tid);
          send({ method: "thread/closed", params: { threadId: tid } });
        }, 50);
        return;
      }
      // Real codex app-server unloads the thread from memory without deleting persisted rollouts on disk.
      if (!stateFile) {
        knownThreads.delete(params.threadId);
      }
      send({ id, result: { unsubscribed: true } });
      return;
    }

    case "turn/start": {
      const turnId = `codex_turn_${++turnSeq}`;
      const threadId = params.threadId;
      const promptText = Array.isArray(params.input)
        ? params.input.map((i) => i.text || "").join("\n")
        : "";
      const state = {
        turnId,
        threadId,
        interrupted: false,
        steers: [],
        failInterruptRpc: promptText.includes("[SCENARIO:INTERRUPT_RPC_FAIL]"),
      };

      if (promptText.includes("[SCENARIO:FAST_COMPLETE_BEFORE_RPC_RETURN]")) {
        // Emit turn/started AND turn/completed BEFORE sending turn/start JSON-RPC response!
        send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
        send({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: "msg_fast", delta: "fast-done" },
        });
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
        setTimeout(() => {
          send({ id, result: { turn: { id: turnId } } });
        }, 30);
        return;
      }

      if (promptText.includes("[SCENARIO:SLOW_TURN_START_DEFERRED_INT_FAIL]")) {
        state.failInterruptRpc = true;
        activeTurns.set(turnId, state);
        setTimeout(() => {
          send({ id, result: { turn: { id: turnId } } });
          send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
        }, 50);
        return;
      }

      if (promptText.includes("[SCENARIO:STDOUT_EOF_HANG]")) {
        activeTurns.set(turnId, state);
        send({ id, result: { turn: { id: turnId } } });
        setImmediate(() => {
          send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
          setTimeout(() => {
            // Close stdout fd without exiting process!
            import("node:fs").then((fs) => {
              try { fs.closeSync(1); } catch {}
            });
          }, 20);
        });
        return;
      }

      if (promptText.includes("[SCENARIO:SLOW_TURN_START]")) {
        activeTurns.set(turnId, state);
        setTimeout(() => {
          send({ id, result: { turn: { id: turnId } } });
          send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
        }, 60);
        return;
      }

      activeTurns.set(turnId, state);
      send({ id, result: { turn: { id: turnId } } });

      // Emit turn/started + scenario based on prompt tag
      setImmediate(async () => {
        send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });

        if (promptText.includes("[SCENARIO:ECHO_MCP_CONFIG]")) {
          const cfg = threadConfigs.get(threadId) || null;
          const hasRunnerTokenInEnv = Boolean(process.env.BETTERMOST_RUNNER_TOKEN);
          const hasBmrtInEnv = Object.values(process.env).some(
            (v) => typeof v === "string" && v.includes("bmrt_"),
          );
          send({
            method: "item/agentMessage/delta",
            params: {
              threadId,
              turnId,
              itemId: "msg_mcp",
              delta: JSON.stringify({
                mcp_servers: cfg?.mcp_servers ?? null,
                hasRunnerTokenInEnv,
                hasBmrtInEnv,
              }),
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:PLAN_DEFAULT_MODEL]")) {
          const planModel = params.collaborationMode?.settings?.model || "MISSING";
          const planEffort = params.collaborationMode?.settings?.reasoning_effort || "MISSING";
          const topEffort = params.effort || "NONE";
          send({
            method: "item/agentMessage/delta",
            params: {
              threadId,
              turnId,
              itemId: "msg_plan",
              delta: `PLAN_MODEL:${planModel}|EFFORT:${topEffort}|COLLAB_EFFORT:${planEffort}`,
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:INTERRUPT_RPC_FAIL]")) {
          // Stay active briefly until turn/interrupt arrives and fails, then complete normally
          return;
        }

        if (promptText.includes("[SCENARIO:STREAM_AND_TOOLS]")) {
          send({
            method: "item/reasoning/summaryTextDelta",
            params: { threadId, turnId, itemId: "r_1", delta: "Planning ", summaryIndex: 0 },
          });
          send({
            method: "item/reasoning/textDelta",
            params: { threadId, turnId, itemId: "r_1", delta: "steps.", contentIndex: 0 },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "r_1", type: "reasoning", summary: ["Planning steps."], content: [] },
            },
          });
          send({
            method: "item/started",
            params: {
              threadId,
              turnId,
              item: { id: "cmd_1", type: "commandExecution", command: "npm test", status: "inProgress" },
            },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "cmd_1",
                type: "commandExecution",
                command: "npm test",
                status: "completed",
                exitCode: 0,
                aggregatedOutput: "all passed",
              },
            },
          });
          send({
            method: "turn/plan/updated",
            params: {
              threadId,
              turnId,
              explanation: "Execution plan",
              plan: [{ step: "Run tests", status: "completed" }],
            },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "msg_1", delta: "Hello " },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "msg_1", delta: `mode=${params.approvalPolicy}/${params.sandboxPolicy?.type}/${params.collaborationMode?.mode || "default"}` },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "msg_1",
                type: "agentMessage",
                text: `Hello mode=${params.approvalPolicy}/${params.sandboxPolicy?.type}/${params.collaborationMode?.mode || "default"}`,
              },
            },
          });
          send({
            method: "thread/tokenUsage/updated",
            params: {
              threadId,
              turnId,
              tokenUsage: {
                last: {
                  inputTokens: 120,
                  outputTokens: 45,
                  cachedInputTokens: 20,
                  reasoningOutputTokens: 10,
                  totalTokens: 165,
                },
              },
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:APPROVAL_AND_INPUT]")) {
          const execRes = await sendServerRequest("execCommandApproval", {
            conversationId: threadId,
            callId: "call_exec_1",
            command: ["rm", "-rf", "tmp"],
            reason: "Clean temporary build dir",
            cwd: params.cwd,
          });
          const patchRes = await sendServerRequest("applyPatchApproval", {
            conversationId: threadId,
            callId: "call_patch_1",
            reason: "Update README.md",
            fileChanges: { "README.md": { type: "update" } },
          });
          const inputRes = await sendServerRequest("item/tool/requestUserInput", {
            threadId,
            turnId,
            itemId: "ask_1",
            questions: [
              {
                id: "env",
                question: "Target environment?",
                options: [{ label: "staging" }, { label: "prod" }],
              },
            ],
          });
          send({
            method: "item/agentMessage/delta",
            params: {
              threadId,
              turnId,
              itemId: "msg_2",
              delta: `decision=${JSON.stringify(execRes.decision)} patch=${JSON.stringify(patchRes.decision)} answers=${JSON.stringify(inputRes.answers)}`,
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:STEER_AND_INTERRUPT]")) {
          // Stay active until steered/interrupted
          return;
        }

        if (
          promptText.includes("[SCENARIO:SPAWN_DEV_SERVER]") ||
          promptText.includes("[SCENARIO:SPAWN_DETACHED_DEV_SERVER]")
        ) {
          const isDetached = promptText.includes("[SCENARIO:SPAWN_DETACHED_DEV_SERVER]");
          const devScript = [
            "const net = require('node:net');",
            "const srv = net.createServer();",
            "srv.listen(0, '127.0.0.1', () => {",
            "  process.stdout.write(JSON.stringify({ pid: process.pid, port: srv.address().port }) + '\\n');",
            "});",
            "setInterval(() => {}, 60_000);",
          ].join(" ");
          const devChild = spawn(process.execPath, ["-e", devScript], {
            detached: isDetached,
            stdio: ["ignore", "pipe", "ignore"],
          });
          const info = await new Promise((resolve, reject) => {
            let buf = "";
            devChild.stdout.setEncoding("utf8");
            devChild.stdout.on("data", (chunk) => {
              buf += chunk;
              const nl = buf.indexOf("\n");
              if (nl !== -1) {
                resolve(JSON.parse(buf.slice(0, nl)));
              }
            });
            devChild.once("error", reject);
          });
          if (isDetached) {
            devChild.unref();
          }
          send({
            method: "item/agentMessage/delta",
            params: {
              threadId,
              turnId,
              itemId: "msg_dev",
              delta: `DEV_SERVER:${JSON.stringify(info)}`,
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        // Default echo scenario (great for handoff prompt fallback verification!)
        send({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: "msg_echo", delta: `ECHO:${promptText}` },
        });
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
        activeTurns.delete(turnId);
      });
      return;
    }

    case "turn/steer": {
      const state = activeTurns.get(params.expectedTurnId);
      if (!state) {
        send({ id, error: { code: -32000, message: "Turn not active" } });
        return;
      }
      const steeredText = params.input?.[0]?.text || "";
      state.steers.push(steeredText);
      send({ id, result: { ok: true } });
      send({
        method: "item/agentMessage/delta",
        params: {
          threadId: state.threadId,
          turnId: state.turnId,
          itemId: "msg_steer",
          delta: `STEERED:${steeredText}`,
        },
      });
      return;
    }

    case "turn/interrupt": {
      const state = activeTurns.get(params.turnId);
      if (state?.failInterruptRpc) {
        send({ id, error: { code: -32000, message: "Interrupt rejected by server" } });
        activeTurns.delete(params.turnId);
        send({
          method: "turn/completed",
          params: { threadId: state.threadId, turn: { id: state.turnId, status: "completed" } },
        });
        return;
      }
      send({ id, result: { ok: true } });
      if (state) {
        state.interrupted = true;
        activeTurns.delete(params.turnId);
        send({
          method: "turn/completed",
          params: { threadId: state.threadId, turn: { id: state.turnId, status: "interrupted" } },
        });
      }
      return;
    }

    default: {
      send({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
    }
  }
});
}
