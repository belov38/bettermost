#!/usr/bin/env node
import * as fs from "node:fs";
import * as http from "node:http";

const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("1.15.0-mock\n");
  process.exit(0);
}

if (args[0] !== "serve") {
  process.stderr.write(`Unknown command: ${args.join(" ")}\n`);
  process.exit(2);
}

// Fail fast if runner secret ever leaked into child env
if (process.env.BETTERMOST_RUNNER_TOKEN) {
  process.stderr.write("FATAL: BETTERMOST_RUNNER_TOKEN leaked to mock OpenCode server!\n");
  process.exit(99);
}

let hostname = "127.0.0.1";
let port = 0;

for (let i = 1; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--hostname" && args[i + 1]) {
    hostname = args[++i];
  } else if (arg.startsWith("--hostname=")) {
    hostname = arg.slice("--hostname=".length);
  } else if (arg === "--port" && args[i + 1]) {
    port = Number(args[++i]);
  } else if (arg.startsWith("--port=")) {
    port = Number(arg.slice("--port=".length));
  }
}

const expectedPassword = process.env.OPENCODE_SERVER_PASSWORD ?? "";
const expectedAuthHeader = expectedPassword
  ? `Basic ${Buffer.from(`opencode:${expectedPassword}`, "utf8").toString("base64")}`
  : "";

if (process.env.MOCK_OPENCODE_PID_LOG) {
  fs.appendFileSync(process.env.MOCK_OPENCODE_PID_LOG, `${process.pid}\n`, "utf8");
}

let sessionCounter = 0;
let msgCounter = 0;
const sessions = new Map();
const sseClients = new Set();
const pendingPermissions = new Map();
const pendingQuestions = new Map();
const activeScenarios = new Map();

function broadcast(event) {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function extractPromptText(body) {
  if (!Array.isArray(body.parts)) return "";
  return body.parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

async function runScenario(sessionId, body) {
  const prompt = extractPromptText(body);
  const existing = activeScenarios.get(sessionId);

  // Follow-up steer message while scenario is running
  if (existing && existing.onSteer) {
    existing.onSteer(prompt);
    return;
  }

  const userMsgId = `msg_${++msgCounter}`;
  const asstMsgId = `msg_${++msgCounter}`;

  broadcast({
    type: "message.updated",
    properties: {
      info: { id: userMsgId, sessionID: sessionId, role: "user" },
    },
  });
  broadcast({
    type: "message.part.updated",
    properties: {
      part: {
        id: `part_user_${userMsgId}`,
        sessionID: sessionId,
        messageID: userMsgId,
        type: "text",
        text: prompt,
      },
    },
  });
  broadcast({
    type: "message.updated",
    properties: {
      info: { id: asstMsgId, sessionID: sessionId, role: "assistant" },
    },
  });

  if (prompt.includes("[SCENARIO:CRASH_MID_TURN]")) {
    setTimeout(() => {
      process.exit(1);
    }, 30);
    return;
  }

  if (prompt.includes("[SCENARIO:STREAM_DELTA_AND_SNAPSHOT]")) {
    const rPartId = `part_reason_${asstMsgId}`;
    const tPartId = `part_text_${asstMsgId}`;
    const toolPartId = `part_tool_${asstMsgId}`;

    // Reasoning delta + done snapshot
    broadcast({
      type: "message.part.updated",
      properties: {
        part: {
          id: rPartId,
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "reasoning",
          text: "",
        },
      },
    });
    broadcast({
      type: "message.part.delta",
      properties: {
        sessionID: sessionId,
        messageID: asstMsgId,
        partID: rPartId,
        field: "text",
        delta: "Analyzing repository...",
      },
    });
    broadcast({
      type: "message.part.updated",
      properties: {
        part: {
          id: rPartId,
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "reasoning",
          text: "Analyzing repository...",
          time: { start: Date.now() - 10, end: Date.now() },
        },
      },
    });

    // Tool call running -> completed with secret to verify redaction
    broadcast({
      type: "message.part.updated",
      properties: {
        part: {
          id: toolPartId,
          callID: "call_bash_1",
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "tool",
          tool: "bash",
          state: {
            status: "running",
            input: { command: "echo Bearer oc_secret_token_999" },
          },
        },
      },
    });
    broadcast({
      type: "message.part.updated",
      properties: {
        part: {
          id: toolPartId,
          callID: "call_bash_1",
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "tool",
          tool: "bash",
          state: {
            status: "completed",
            input: { command: "echo Bearer oc_secret_token_999" },
            output: "ok Bearer oc_secret_token_999",
          },
        },
      },
    });

    // Text via incremental delta followed by full snapshot (must NOT duplicate "Hello "!)
    broadcast({
      type: "message.part.updated",
      properties: {
        part: {
          id: tPartId,
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "text",
          text: "",
        },
      },
    });
    broadcast({
      type: "message.part.delta",
      properties: {
        sessionID: sessionId,
        messageID: asstMsgId,
        partID: tPartId,
        field: "text",
        delta: "Hello ",
      },
    });
    broadcast({
      type: "message.part.updated",
      properties: {
        part: {
          id: tPartId,
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "text",
          text: "Hello world!",
        },
      },
    });

    // Token usage update
    broadcast({
      type: "message.updated",
      properties: {
        info: {
          id: asstMsgId,
          sessionID: sessionId,
          role: "assistant",
          tokens: {
            input: 80,
            output: 30,
            reasoning: 12,
            cache: { read: 15, write: 0 },
          },
        },
      },
    });

    broadcast({
      type: "session.status",
      properties: {
        sessionID: sessionId,
        status: { type: "idle" },
      },
    });
    return;
  }

  if (
    prompt.includes("[SCENARIO:PERMISSION_V2_AND_QUESTION]") ||
    prompt.includes("[SCENARIO:PERMISSION_V1_FALLBACK]")
  ) {
    const useV1Only = prompt.includes("[SCENARIO:PERMISSION_V1_FALLBACK]");
    const permId = useV1Only ? "perm_v1_1" : "perm_v2_1";

    const permReply = await new Promise((resolve) => {
      pendingPermissions.set(permId, { sessionId, useV1Only, resolve });
      broadcast({
        type: "permission.asked",
        properties: {
          id: permId,
          sessionID: sessionId,
          permission: "bash",
          patterns: ["rm -rf tmp"],
          metadata: { command: "rm -rf tmp", token: "secret_perm_val" },
        },
      });
    });

    let answerSummary = "";
    if (!useV1Only) {
      const qId = "q_ask_1";
      const qAnswers = await new Promise((resolve) => {
        pendingQuestions.set(qId, { sessionId, resolve });
        broadcast({
          type: "question.asked",
          properties: {
            id: qId,
            sessionID: sessionId,
            questions: [
              {
                header: "Target",
                question: "Which target should be built?",
                options: [
                  { label: "linux", description: "Linux amd64" },
                  { label: "darwin", description: "macOS arm64" },
                ],
                multiple: false,
              },
            ],
          },
        });
      });
      answerSummary = ` ANSWERS=${JSON.stringify(qAnswers)}`;
    }

    broadcast({
      type: "message.part.updated",
      properties: {
        part: {
          id: `part_text_${asstMsgId}`,
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "text",
          text: `PERM=${JSON.stringify(permReply)}${answerSummary}`,
        },
      },
    });
    broadcast({
      type: "session.idle",
      properties: { sessionID: sessionId },
    });
    return;
  }

  if (prompt.includes("[SCENARIO:STEER_AND_ABORT]")) {
    const tPartId = `part_text_${asstMsgId}`;
    let acc = "STARTED";
    broadcast({
      type: "message.part.updated",
      properties: {
        part: {
          id: tPartId,
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "text",
          text: acc,
        },
      },
    });

    await new Promise((resolve) => {
      activeScenarios.set(sessionId, {
        onSteer: (msg) => {
          acc += `|STEERED:${msg}`;
          broadcast({
            type: "message.part.updated",
            properties: {
              part: {
                id: tPartId,
                sessionID: sessionId,
                messageID: asstMsgId,
                type: "text",
                text: acc,
              },
            },
          });
        },
        onAbort: () => {
          activeScenarios.delete(sessionId);
          broadcast({
            type: "session.error",
            properties: {
              sessionID: sessionId,
              error: { name: "MessageAbortedError", data: { message: "Aborted" } },
            },
          });
          resolve();
        },
      });
    });
    return;
  }

  // Default echo scenario
  const modeNote = body.agent ? ` AGENT=${body.agent}` : "";
  const modelNote = body.model ? ` MODEL=${body.model.providerID}/${body.model.modelID}` : "";
  broadcast({
    type: "message.part.updated",
    properties: {
      part: {
        id: `part_text_${asstMsgId}`,
        sessionID: sessionId,
        messageID: asstMsgId,
        type: "text",
        text: `ECHO:${prompt}${modeNote}${modelNote}`,
      },
    },
  });
  broadcast({
    type: "session.status",
    properties: {
      sessionID: sessionId,
      status: { type: "idle" },
    },
  });
}

const server = http.createServer(async (req, res) => {
  if (expectedAuthHeader && req.headers.authorization !== expectedAuthHeader) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  const url = new URL(req.url ?? "/", `http://${hostname}:${port}`);
  const pathname = url.pathname;
  const method = req.method ?? "GET";

  if (method === "GET" && pathname === "/global/health") {
    sendJson(res, 200, { healthy: true, version: "1.15.0-mock" });
    return;
  }

  if (method === "GET" && pathname === "/provider") {
    sendJson(res, 200, {
      all: [
        {
          id: "openai",
          name: "OpenAI",
          models: {
            "gpt-5": { id: "gpt-5", name: "GPT-5", limit: { context: 200000 } },
          },
        },
        {
          id: "anthropic",
          name: "Anthropic",
          models: {
            "claude-sonnet-4-5": {
              id: "claude-sonnet-4-5",
              name: "Claude Sonnet 4.5",
              limit: { context: 200000 },
            },
          },
        },
      ],
      connected: ["openai", "anthropic"],
      default: { openai: "gpt-5" },
    });
    return;
  }

  if (method === "GET" && (pathname === "/event" || pathname === "/global/event")) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
    sseClients.add(res);
    req.on("close", () => {
      sseClients.delete(res);
    });
    return;
  }

  if (method === "POST" && pathname === "/session") {
    const body = await readJsonBody(req);
    const id = `oc_sess_${++sessionCounter}`;
    const sess = {
      id,
      directory: url.searchParams.get("directory") ?? req.headers["x-opencode-directory"] ?? "",
      permission: body.permission,
    };
    sessions.set(id, sess);
    sendJson(res, 200, sess);
    return;
  }

  const getSessionMatch = /^\/session\/([^/]+)$/.exec(pathname);
  if (method === "GET" && getSessionMatch) {
    const id = decodeURIComponent(getSessionMatch[1]);
    if (id === "transient_500_sess") {
      sendJson(res, 500, { error: "Internal transient error" });
      return;
    }
    const sess = sessions.get(id);
    if (!sess) {
      sendJson(res, 404, { error: `Session ${id} not found` });
      return;
    }
    sendJson(res, 200, sess);
    return;
  }

  const promptMatch = /^\/session\/([^/]+)\/prompt_async$/.exec(pathname);
  if (method === "POST" && promptMatch) {
    const id = decodeURIComponent(promptMatch[1]);
    if (!sessions.has(id)) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    const body = await readJsonBody(req);
    res.writeHead(204);
    res.end();
    void runScenario(id, body);
    return;
  }

  const abortMatch = /^\/session\/([^/]+)\/abort$/.exec(pathname);
  if (method === "POST" && abortMatch) {
    const id = decodeURIComponent(abortMatch[1]);
    const active = activeScenarios.get(id);
    if (active && active.onAbort) {
      active.onAbort();
    } else {
      broadcast({
        type: "session.status",
        properties: { sessionID: id, status: { type: "idle" } },
      });
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  const permV2Match = /^\/permission\/([^/]+)\/reply$/.exec(pathname);
  if (method === "POST" && permV2Match) {
    const reqId = decodeURIComponent(permV2Match[1]);
    const pending = pendingPermissions.get(reqId);
    if (!pending || pending.useV1Only) {
      sendJson(res, 404, { error: "v2 permission endpoint not available" });
      return;
    }
    const body = await readJsonBody(req);
    pendingPermissions.delete(reqId);
    pending.resolve({ api: "v2", reply: body.reply });
    sendJson(res, 200, { ok: true });
    return;
  }

  const permV1Match = /^\/session\/([^/]+)\/permissions\/([^/]+)$/.exec(pathname);
  if (method === "POST" && permV1Match) {
    const reqId = decodeURIComponent(permV1Match[2]);
    const pending = pendingPermissions.get(reqId);
    if (!pending) {
      sendJson(res, 404, { error: "permission request not found" });
      return;
    }
    const body = await readJsonBody(req);
    pendingPermissions.delete(reqId);
    pending.resolve({ api: "v1", response: body.response });
    sendJson(res, 200, { ok: true });
    return;
  }

  const qReplyMatch = /^\/question\/([^/]+)\/reply$/.exec(pathname);
  if (method === "POST" && qReplyMatch) {
    const reqId = decodeURIComponent(qReplyMatch[1]);
    const pending = pendingQuestions.get(reqId);
    if (!pending) {
      sendJson(res, 404, { error: "question not found" });
      return;
    }
    const body = await readJsonBody(req);
    pendingQuestions.delete(reqId);
    pending.resolve({ answered: true, answers: body.answers });
    sendJson(res, 200, { ok: true });
    return;
  }

  const qRejectMatch = /^\/question\/([^/]+)\/reject$/.exec(pathname);
  if (method === "POST" && qRejectMatch) {
    const reqId = decodeURIComponent(qRejectMatch[1]);
    const pending = pendingQuestions.get(reqId);
    if (pending) {
      pendingQuestions.delete(reqId);
      pending.resolve({ answered: false, rejected: true });
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: `Unhandled route ${method} ${pathname}` });
});

server.listen(port, hostname, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  process.stdout.write(`opencode server listening on http://${hostname}:${actualPort}\n`);
});

const shutdown = () => {
  for (const res of sseClients) {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
