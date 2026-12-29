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
const persistedThreads = new Set();
const closingThreads = new Set();
if (stateFile && fs.existsSync(stateFile)) {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (Array.isArray(saved.knownThreads)) {
      for (const id of saved.knownThreads) {
        knownThreads.add(id);
        persistedThreads.add(id);
      }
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
const threadModels = new Map();
const unsubscribeCounts = new Map();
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
      const version = process.env.MOCK_CODEX_VERSION || "0.99.0-mock";
      send({
        id,
        result: {
          userAgent: `codex-app-server/${version} (test)`,
          capabilities: { experimentalApi: Boolean(params?.capabilities?.experimentalApi) },
        },
      });
      return;
    }

    case "config/read": {
      const limitEnv = process.env.MOCK_CODEX_COMPACT_LIMIT;
      send({
        id,
        result: {
          config: {
            ...(limitEnv !== undefined ? { model_auto_compact_token_limit: Number(limitEnv) } : {}),
          },
        },
      });
      return;
    }

    case "account/rateLimits/read": {
      if (process.env.MOCK_CODEX_RATE_LIMIT_MODE === "exhausted") {
        send({
          id,
          result: {
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, resetsAt: 2000100000, windowDurationMins: 300 },
            },
          },
        });
      } else {
        send({ id, error: { code: -32600, message: "Not signed in." } });
      }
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
      persistedThreads.add(threadId);
      persistState();
      if (params.config) {
        threadConfigs.set(threadId, params.config);
      } else {
        threadConfigs.delete(threadId);
      }
      if (typeof params.model === "string" && params.model.length > 0) {
        threadModels.set(threadId, params.model);
      }
      send({
        id,
        result: {
          thread: { id: threadId, createdAt: 1733270000, updatedAt: 1733270000 },
          ...(threadModels.has(threadId) ? { model: threadModels.get(threadId) } : {}),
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
      if (!knownThreads.has(params.threadId) && !persistedThreads.has(params.threadId)) {
        send({
          id,
          error: { code: -32004, message: `Thread ${params.threadId} not found` },
        });
        return;
      }
      knownThreads.add(params.threadId);
      if (params.config) {
        threadConfigs.set(params.threadId, params.config);
      } else {
        threadConfigs.delete(params.threadId);
      }
      const resumedModel =
        process.env.MOCK_CODEX_RESUME_MODEL ||
        (typeof params.model === "string" && params.model.length > 0 ? params.model : undefined) ||
        threadModels.get(params.threadId);
      if (resumedModel) {
        threadModels.set(params.threadId, resumedModel);
      }
      send({
        id,
        result: {
          thread: { id: params.threadId, createdAt: 1733270000, updatedAt: 1733270001 },
          ...(resumedModel ? { model: resumedModel } : {}),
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
      unsubscribeCounts.set(params.threadId, (unsubscribeCounts.get(params.threadId) ?? 0) + 1);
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

    case "thread/compact/start": {
      if (process.env.MOCK_CODEX_NO_COMPACT_START === "1") {
        send({
          id,
          error: { code: -32601, message: "Method not found: thread/compact/start" },
        });
        return;
      }
      const turnId = `codex_compact_${++turnSeq}`;
      const threadId = params.threadId;
      send({ id, result: { turn: { id: turnId } } });
      setImmediate(() => {
        send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
        send({ method: "thread/compacted", params: { threadId, turnId } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      });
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
        steerMode: promptText.includes("[SCENARIO:STEER_RECEIPTS_RECORDED]")
          ? "record"
          : promptText.includes("[SCENARIO:STEER_RECEIPTS_UNREAD]")
            ? "unread"
            : promptText.includes("[SCENARIO:STEER_RECEIPTS_REJECT]")
              ? "reject"
              : promptText.includes("[SCENARIO:STEER_LATE_REJECT]")
                ? "lateReject"
                : promptText.includes("[SCENARIO:STEER_CRASH]")
                  ? "crash"
                  : "legacy",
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

      if (promptText.includes("[SCENARIO:TURN_START_MISSING_TURN_ID]")) {
        // Return turn/start result without turn.id; real turnId arrives only on notifications.
        send({ id, result: {} });
        setTimeout(() => {
          send({
            method: "item/reasoning/summaryTextDelta",
            params: { threadId, turnId, itemId: "rs_missing", delta: "Inspecting..." },
          });
          send({
            method: "item/started",
            params: {
              threadId,
              turnId,
              item: { id: "cmd_missing", type: "commandExecution", command: "ls", status: "inProgress" },
            },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "cmd_missing", type: "commandExecution", command: "ls", status: "completed", exitCode: 0 },
            },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "msg_missing", delta: "Answer after missing turn.id" },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "msg_missing", type: "agentMessage", phase: "final_answer", text: "Answer after missing turn.id" },
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        }, 20);
        return;
      }

      if (promptText.includes("[SCENARIO:MISMATCHED_TURN_ID_COMPLETED_BEFORE_RESPONSE]")) {
        // Stray foreign notification binds pending turn BEFORE turn/start resolves, then the real
        // turn/completed arrives BEFORE the turn/start RPC response!
        const wrongTurnId = "foreign_turn_999";
        send({
          method: "item/reasoning/summaryTextDelta",
          params: { threadId, turnId: wrongTurnId, itemId: "rs_wrong", delta: "stray" },
        });
        setTimeout(() => {
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "msg_early", delta: "Completed before turn/start response" },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          setTimeout(() => {
            send({ id, result: { turn: { id: turnId } } });
          }, 15);
        }, 15);
        return;
      }

      if (promptText.includes("[SCENARIO:PHASELESS_IDENTICAL_MESSAGES]")) {
        send({ id, result: { turn: { id: turnId } } });
        setImmediate(() => {
          send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
          send({
            method: "item/completed",
            params: { threadId, turnId, item: { id: "m_p1", type: "agentMessage", text: "A" } },
          });
          send({
            method: "item/completed",
            params: { threadId, turnId, item: { id: "m_p2", type: "agentMessage", text: "B" } },
          });
          send({
            method: "item/completed",
            params: { threadId, turnId, item: { id: "m_p3", type: "agentMessage", text: "A" } },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        });
        return;
      }

      if (promptText.includes("[SCENARIO:MISMATCHED_TURN_ID_REBIND]")) {
        // A stray notification binds a wrong turnId before turn/start resolves with the authoritative turnId.
        const wrongTurnId = "foreign_turn_999";
        send({
          method: "item/reasoning/summaryTextDelta",
          params: { threadId, turnId: wrongTurnId, itemId: "rs_wrong", delta: "stray" },
        });
        setTimeout(() => {
          send({ id, result: { turn: { id: turnId } } });
          setTimeout(() => {
            // Stray notification with old wrongTurnId must now be ignored.
            send({
              method: "item/agentMessage/delta",
              params: { threadId, turnId: wrongTurnId, itemId: "msg_wrong", delta: "STRAY_SHOULD_DROP" },
            });
            // Authoritative turnId events must all be delivered!
            send({
              method: "item/completed",
              params: {
                threadId,
                turnId,
                item: { id: "cmd_rebound", type: "commandExecution", command: "pwd", status: "completed", exitCode: 0 },
              },
            });
            send({
              method: "item/agentMessage/delta",
              params: { threadId, turnId, itemId: "msg_rebound", delta: "Rebound answer" },
            });
            send({
              method: "item/completed",
              params: {
                threadId,
                turnId,
                item: { id: "msg_rebound", type: "agentMessage", phase: "final_answer", text: "Rebound answer" },
              },
            });
            send({
              method: "turn/completed",
              params: { threadId, turn: { id: turnId, status: "completed" } },
            });
          }, 15);
        }, 15);
        return;
      }

      if (promptText.includes("[SCENARIO:SETTLED_TURN_STALE_EVENT:")) {
        const match = /\[SCENARIO:SETTLED_TURN_STALE_EVENT:([^\]]+)\]/.exec(promptText);
        const staleTurnId = match?.[1] || "codex_turn_1";
        // Emit delayed item/completed and turn/completed from the already-settled previous turn
        // BEFORE returning turn/start for the new turn!
        send({
          method: "item/agentMessage/delta",
          params: { threadId, turnId: staleTurnId, itemId: "msg_stale", delta: "STALE_LEAK" },
        });
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: staleTurnId, status: "completed" } },
        });
        setTimeout(() => {
          send({ id, result: { turn: { id: turnId } } });
          setTimeout(() => {
            send({
              method: "item/agentMessage/delta",
              params: { threadId, turnId, itemId: "msg_fresh", delta: "Fresh turn answer" },
            });
            send({
              method: "item/completed",
              params: {
                threadId,
                turnId,
                item: { id: "msg_fresh", type: "agentMessage", phase: "final_answer", text: "Fresh turn answer" },
              },
            });
            send({
              method: "turn/completed",
              params: { threadId, turn: { id: turnId, status: "completed" } },
            });
          }, 15);
        }, 15);
        return;
      }

      if (promptText.includes("[SCENARIO:FINAL_TEXT_FROM_TURN_COMPLETED_ITEMS]")) {
        send({ id, result: { turn: { id: turnId } } });
        setImmediate(() => {
          send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
          send({
            method: "turn/completed",
            params: {
              threadId,
              turn: {
                id: turnId,
                status: "completed",
                items: [
                  { id: "m_commentary", type: "agentMessage", phase: "commentary", text: "Working..." },
                  { id: "m_final", type: "agentMessage", phase: "final_answer", text: "Recovered from turn.items" },
                ],
              },
            },
          });
        });
        return;
      }

      if (promptText.includes("[SCENARIO:FINAL_TEXT_FROM_COMPLETED_AGENT_MESSAGE]")) {
        send({ id, result: { turn: { id: turnId } } });
        setImmediate(() => {
          send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "m_only_item", type: "agentMessage", phase: "final_answer", text: "Only in item/completed" },
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        });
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

        if (promptText.includes("[SCENARIO:CRASH_MID_TURN]")) {
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "msg_crash", delta: "partial " },
          });
          setTimeout(() => process.exit(1), 20);
          return;
        }

        if (promptText.includes("[SCENARIO:HOLD]")) {
          // Never completes; the process ends when the runner closes stdin (or dies).
          return;
        }

        if (promptText.includes("[SCENARIO:SLOW_STREAM]")) {
          // 20 deltas "t0 " .. "t19 ", 50 ms apart, then completes.
          for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 50));
            send({
              method: "item/agentMessage/delta",
              params: { threadId, turnId, itemId: "msg_slow", delta: `t${i} ` },
            });
          }
          send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:AUDIO_TOO_LONG]")) {
          send({
            method: "turn/completed",
            params: {
              threadId,
              turn: {
                id: turnId,
                status: "failed",
                error: {
                  message: "The audio input is too long. Max 1500s",
                  codexErrorInfo: "badRequest",
                },
              },
            },
          });
          return;
        }

        if (promptText.includes("[SCENARIO:FILE_CHANGES]")) {
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "fc_add",
                type: "fileChange",
                status: "completed",
                changes: [{ path: "src/new.ts", kind: { type: "add" }, diff: "export const a = 1;\n" }],
              },
            },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "fc_del",
                type: "fileChange",
                status: "completed",
                changes: [{ path: "src/old.ts", kind: { type: "delete" }, diff: "export const old = 1;\n" }],
              },
            },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "fc_move",
                type: "fileChange",
                status: "completed",
                changes: [
                  {
                    path: "src/before.ts",
                    kind: { type: "update", move_path: "src/after.ts" },
                    diff: "",
                  },
                ],
              },
            },
          });
          send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
          return;
        }

        if (promptText.includes("[SCENARIO:ECHO_THREAD_CONFIG]")) {
          const cfg = threadConfigs.get(threadId) || null;
          send({
            method: "item/agentMessage/delta",
            params: {
              threadId,
              turnId,
              itemId: "msg_cfg",
              delta: JSON.stringify({
                config: cfg,
                unsubscribes: unsubscribeCounts.get(threadId) ?? 0,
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
          try {
            const execRes = await sendServerRequest("execCommandApproval", {
              conversationId: threadId,
              callId: "call_exec_1",
              command: ["rm", "-rf", "tmp"],
              reason: "Clean temporary build dir",
              cwd: params.cwd,
            });
            if (state.interrupted) return;
            const patchRes = await sendServerRequest("applyPatchApproval", {
              conversationId: threadId,
              callId: "call_patch_1",
              reason: "Update README.md",
              fileChanges: { "README.md": { type: "update" } },
            });
            if (state.interrupted) return;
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
            if (state.interrupted) return;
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
          } catch {
            // Turn was interrupted or client rejected the pending approval/input request.
          }
          return;
        }

        if (
          promptText.includes("[SCENARIO:STEER_AND_INTERRUPT]") ||
          promptText.includes("[SCENARIO:STEER_RECEIPTS_UNREAD]") ||
          promptText.includes("[SCENARIO:STEER_RECEIPTS_RECORDED]") ||
          promptText.includes("[SCENARIO:STEER_RECEIPTS_REJECT]") ||
          promptText.includes("[SCENARIO:STEER_LATE_REJECT]") ||
          promptText.includes("[SCENARIO:STEER_CRASH]")
        ) {
          // Stay active until steered/interrupted/crashed
          return;
        }

        if (promptText.includes("[SCENARIO:ECHO_WITH_RECEIPT]")) {
          if (params.clientUserMessageId) {
            send({
              method: "item/started",
              params: {
                threadId,
                turnId,
                item: {
                  id: `um_prompt_${turnId}`,
                  type: "userMessage",
                  clientId: params.clientUserMessageId,
                },
              },
            });
          }
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "msg_echo_rcpt", delta: `PROMPT:${promptText}` },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:PHASELESS_REPLIES]")) {
          // Non-OpenAI models emit agentMessage items without a `phase` field.
          send({
            method: "item/started",
            params: { threadId, turnId, item: { id: "a", type: "agentMessage" } },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "a", delta: "Checking the files" },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "a", type: "agentMessage", text: "Checking the files" },
            },
          });
          send({
            method: "item/started",
            params: { threadId, turnId, item: { id: "b", type: "agentMessage" } },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "b", delta: "Here is the long answer" },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "b", type: "agentMessage", text: "Here is the long answer" },
            },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "c", type: "agentMessage", text: "Checking the files" },
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:FINAL_ANSWER_RETRY_DEDUP]")) {
          // First tagged final_answer streams and completes.
          send({
            method: "item/started",
            params: {
              threadId,
              turnId,
              item: { id: "f1", type: "agentMessage", phase: "final_answer" },
            },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "f1", delta: "Done." },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "f1", type: "agentMessage", phase: "final_answer", text: "Done." },
            },
          });
          // Duplicate tagged final_answer retry must be suppressed.
          send({
            method: "item/started",
            params: {
              threadId,
              turnId,
              item: { id: "f2", type: "agentMessage", phase: "final_answer" },
            },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "f2", delta: "Done." },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "f2", type: "agentMessage", phase: "final_answer", text: "Done." },
            },
          });
          // Distinct tagged final_answer must be kept and flushed on completion.
          send({
            method: "item/started",
            params: {
              threadId,
              turnId,
              item: { id: "f3", type: "agentMessage", phase: "final_answer" },
            },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "f3", delta: "Updated." },
          });
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "f3", type: "agentMessage", phase: "final_answer", text: "Updated." },
            },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:AUDIO_REJECTED]")) {
          send({
            method: "error",
            params: {
              threadId,
              turnId,
              willRetry: false,
              error: { message: "Audio input is not supported by this model", codexErrorInfo: "other" },
            },
          });
          send({
            method: "turn/completed",
            params: {
              threadId,
              turn: { id: turnId, status: "failed", error: { message: "The turn failed" } },
            },
          });
          activeTurns.delete(turnId);
          return;
        }

        const stalledMatch = /\[SCENARIO:STALLED_429:([a-z-]+)\]/.exec(promptText);
        if (stalledMatch) {
          const variant = stalledMatch[1];
          if (variant === "expired-snapshot") {
            send({
              method: "account/rateLimits/updated",
              params: {
                rateLimits: {
                  limitId: "codex",
                  primary: { usedPercent: 100, resetsAt: 300, windowDurationMins: 300 },
                },
              },
            });
          }
          const code =
            variant === "retry-exhaustion"
              ? "responseTooManyFailedAttempts"
              : "responseStreamDisconnected";
          const details =
            variant === "quota-message"
              ? "You’ve hit your usage limit. Try again later."
              : "exceeded retry limit, last status: 429 Too Many Requests";
          send({
            method: "error",
            params: {
              threadId,
              turnId,
              willRetry: true,
              error: {
                message: "Reconnecting... 1/5",
                additionalDetails: details,
                codexErrorInfo: { [code]: { httpStatusCode: 429 } },
              },
            },
          });
          // Stay stalled until the driver's retry watchdog interrupts and fails the turn.
          return;
        }

        if (promptText.includes("[SCENARIO:LATE_USAGE_DEDUP]")) {
          // Restored previous turn seeds baseline.
          send({
            method: "thread/tokenUsage/updated",
            params: {
              threadId,
              turnId: "prev_turn",
              tokenUsage: {
                total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 0 },
                last: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 0 },
              },
            },
          });
          // Current turn response 1 -> delta (40, 20, 5)
          send({
            method: "thread/tokenUsage/updated",
            params: {
              threadId,
              turnId,
              tokenUsage: {
                total: { inputTokens: 140, cachedInputTokens: 60, outputTokens: 25, reasoningOutputTokens: 0 },
                last: { inputTokens: 30, cachedInputTokens: 15, outputTokens: 4, reasoningOutputTokens: 0 },
              },
            },
          });
          // Late duplicate snapshot from previous turn (regressed total) MUST NOT reset baseline!
          send({
            method: "thread/tokenUsage/updated",
            params: {
              threadId,
              turnId: "prev_turn",
              tokenUsage: {
                total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 0 },
                last: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 0 },
              },
            },
          });
          // Current turn response 2 -> delta (30, 15, 4); total for turn = (70, 35, 9)
          send({
            method: "thread/tokenUsage/updated",
            params: {
              threadId,
              turnId,
              tokenUsage: {
                total: { inputTokens: 170, cachedInputTokens: 75, outputTokens: 29, reasoningOutputTokens: 0 },
                last: { inputTokens: 30, cachedInputTokens: 15, outputTokens: 4, reasoningOutputTokens: 0 },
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

        if (promptText.includes("[SCENARIO:HOOK_WARNING_ANSI]")) {
          send({
            method: "hook/completed",
            params: {
              threadId,
              turnId,
              run: {
                id: "stop:0:/home/me/.codex/hooks.json",
                eventName: "stop",
                source: "user",
                status: "completed",
                entries: [
                  {
                    kind: "warning",
                    text: "\u001b[1m\u001b[38;2;166;227;161m[catellect]\u001b[0m \u001b[1mmain*\u001b[0m +25 -1 ?3",
                  },
                ],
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

        if (promptText.includes("[SCENARIO:MODEL_SETTINGS_UPDATE]")) {
          send({
            method: "thread/settings/updated",
            params: {
              threadId,
              threadSettings: { model: "gpt-6-luna", effort: "medium" },
            },
          });
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "msg_m1", delta: `TURN_MODEL:${params.model || "NONE"}` },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes("[SCENARIO:ECHO_TURN_MODEL]")) {
          send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "msg_m2", delta: `TURN_MODEL:${params.model || "NONE"}` },
          });
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
          activeTurns.delete(turnId);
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
      if (state.steerMode === "reject") {
        send({ id, error: { code: -32000, message: "Steer rejected" } });
        return;
      }
      if (state.steerMode === "lateReject") {
        // The turn fails first; the rejection of the steer follows it.
        activeTurns.delete(state.turnId);
        send({
          method: "turn/completed",
          params: {
            threadId: state.threadId,
            turn: { id: state.turnId, status: "failed", error: { message: "boom" } },
          },
        });
        setTimeout(() => send({ id, error: { code: -32000, message: "Turn not active" } }), 200);
        return;
      }
      const steeredText = params.input?.[0]?.text || "";
      state.steers.push(steeredText);
      if (state.steerMode === "record") {
        send({
          method: "item/started",
          params: {
            threadId: state.threadId,
            turnId: state.turnId,
            item: {
              id: `um_steer_${state.steers.length}`,
              type: "userMessage",
              clientId: params.clientUserMessageId,
            },
          },
        });
        send({ id, result: { ok: true } });
        return;
      }
      if (state.steerMode === "unread") {
        send({ id, result: { ok: true } });
        return;
      }
      if (state.steerMode === "crash") {
        send({ id, result: { ok: true } });
        setTimeout(() => process.exit(1), 20);
        return;
      }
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
