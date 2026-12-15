#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";

const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("1.19.6-mock\n");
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
const globalSseOnly = process.env.MOCK_OPENCODE_GLOBAL_SSE_ONLY === "1";
const emptyConnected = process.env.MOCK_OPENCODE_EMPTY_CONNECTED === "1";

if (process.env.MOCK_OPENCODE_PID_LOG) {
  fs.appendFileSync(process.env.MOCK_OPENCODE_PID_LOG, `${process.pid}\n`, "utf8");
}

let sessionCounter = 0;
let msgCounter = 0;
const sessions = new Map();
const stateFile = process.env.MOCK_OPENCODE_STATE_FILE;
if (stateFile && fs.existsSync(stateFile)) {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (typeof saved.sessionCounter === "number") {
      sessionCounter = saved.sessionCounter;
    }
    if (Array.isArray(saved.sessions)) {
      for (const s of saved.sessions) {
        if (s && typeof s.id === "string") {
          sessions.set(s.id, s);
        }
      }
    }
  } catch {
    // ignore corrupt state
  }
}
function persistSessions() {
  if (!stateFile) return;
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ sessionCounter, sessions: [...sessions.values()] }),
    "utf8",
  );
}
const sessionStatuses = new Map(); // sessionId -> { type: "busy" | "idle" | "retry" }
const sessionMessages = new Map(); // sessionId -> array of { info, parts }
const sseClients = new Set(); // { res, directory, isGlobal }
const pendingPermissions = new Map();
const pendingQuestions = new Map();
const activeScenarios = new Map();
const permFailOnce = new Set();
const promptCalledSessions = [];
const abortedLog = [];
const rejectedPermsLog = [];
const statusQueryDirs = [];

function broadcast(event, directory) {
  for (const client of sseClients) {
    try {
      const payload = client.isGlobal
        ? { ...(directory ? { directory } : {}), payload: event }
        : event;
      if (!client.isGlobal && directory && client.directory && client.directory !== directory) {
        continue;
      }
      client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      sseClients.delete(client);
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
  const sess = sessions.get(sessionId);
  const dir = sess?.directory ?? "";
  const prompt = extractPromptText(body);
  const existing = activeScenarios.get(sessionId);

  if (existing && existing.onSteer) {
    existing.onSteer(prompt);
    return;
  }

  sessionStatuses.set(sessionId, { type: "busy" });
  const userMsgId = `msg_${++msgCounter}`;
  const asstMsgId = `msg_${++msgCounter}`;

  broadcast(
    {
      type: "message.updated",
      properties: { info: { id: userMsgId, sessionID: sessionId, role: "user" } },
    },
    dir,
  );
  broadcast(
    {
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
    },
    dir,
  );
  broadcast(
    {
      type: "message.updated",
      properties: { info: { id: asstMsgId, sessionID: sessionId, role: "assistant" } },
    },
    dir,
  );

  if (prompt.includes("[SCENARIO:CRASH_MID_TURN]")) {
    setTimeout(() => {
      process.exit(1);
    }, 30);
    return;
  }

  if (prompt.includes("[SCENARIO:SSE_DROP_AND_FINISH]")) {
    broadcast(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: `part_text_${asstMsgId}`,
            sessionID: sessionId,
            messageID: asstMsgId,
            type: "text",
            text: "Before drop",
          },
        },
      },
      dir,
    );
    // Drop all SSE connections, then finish turn while disconnected with confirmed completed message!
    setTimeout(() => {
      for (const client of [...sseClients]) {
        sseClients.delete(client);
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
      sessionMessages.set(sessionId, [
        {
          info: { id: asstMsgId, sessionID: sessionId, role: "assistant", time: { completed: Date.now() }, finish: "stop" },
          parts: [{ id: `part_text_${asstMsgId}`, type: "text", text: "Before drop + after drop" }],
        },
      ]);
      sessionStatuses.set(sessionId, { type: "idle" });
    }, 30);
    return;
  }

  if (prompt.includes("[SCENARIO:SSE_DROP_RETRY_THEN_ERROR]")) {
    // Drop SSE, put session in "retry" first (must NOT complete!), then transition to idle with error message (#4)
    setTimeout(() => {
      sessionStatuses.set(sessionId, { type: "retry" });
      for (const client of [...sseClients]) {
        sseClients.delete(client);
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
      // After reconnect observes "retry", drop again and finish with error!
      setTimeout(() => {
        sessionMessages.set(sessionId, [
          {
            info: {
              id: asstMsgId,
              sessionID: sessionId,
              role: "assistant",
              error: { name: "ProviderError", data: { message: "Upstream 502 error" } },
            },
            parts: [],
          },
        ]);
        sessionStatuses.set(sessionId, { type: "idle" });
        for (const client of [...sseClients]) {
          sseClients.delete(client);
          try {
            client.res.end();
          } catch {
            // ignore
          }
        }
      }, 400);
    }, 30);
    return;
  }

  if (prompt.includes("[SCENARIO:STREAM_DELTA_AND_SNAPSHOT]")) {
    const rPartId = `part_reason_${asstMsgId}`;
    const tPartId = `part_text_${asstMsgId}`;
    const toolPartId = `part_tool_${asstMsgId}`;
    const asstMsgId2 = `msg_${++msgCounter}`;

    broadcast(
      {
        type: "message.part.updated",
        properties: {
          part: { id: rPartId, sessionID: sessionId, messageID: asstMsgId, type: "reasoning", text: "" },
        },
      },
      dir,
    );
    broadcast(
      {
        type: "message.part.delta",
        properties: { sessionID: sessionId, messageID: asstMsgId, partID: rPartId, field: "text", delta: "Analyzing repository..." },
      },
      dir,
    );
    broadcast(
      {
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
      },
      dir,
    );

    // Tool call with secret in BOTH title AND input/output (#18)
    broadcast(
      {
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
              title: "Run curl Bearer oc_title_secret_777",
              input: { command: "echo Bearer oc_secret_token_999" },
            },
          },
        },
      },
      dir,
    );
    broadcast(
      {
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
              title: "Ran curl Bearer oc_title_secret_777",
              input: { command: "echo Bearer oc_secret_token_999" },
              output: "ok Bearer oc_secret_token_999",
            },
          },
        },
      },
      dir,
    );

    broadcast(
      {
        type: "message.part.updated",
        properties: {
          part: { id: tPartId, sessionID: sessionId, messageID: asstMsgId, type: "text", text: "" },
        },
      },
      dir,
    );
    broadcast(
      {
        type: "message.part.delta",
        properties: { sessionID: sessionId, messageID: asstMsgId, partID: tPartId, field: "text", delta: "Hello " },
      },
      dir,
    );
    broadcast(
      {
        type: "message.part.updated",
        properties: {
          part: { id: tPartId, sessionID: sessionId, messageID: asstMsgId, type: "text", text: "Hello world!" },
        },
      },
      dir,
    );

    // Multi-step token usage across 2 distinct assistant message IDs (#17)
    broadcast(
      {
        type: "message.updated",
        properties: {
          info: {
            id: asstMsgId,
            sessionID: sessionId,
            role: "assistant",
            tokens: { input: 50, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
          },
        },
      },
      dir,
    );
    broadcast(
      {
        type: "message.updated",
        properties: {
          info: {
            id: asstMsgId2,
            sessionID: sessionId,
            role: "assistant",
            tokens: { input: 30, output: 10, reasoning: 7, cache: { read: 5, write: 0 } },
          },
        },
      },
      dir,
    );

    sessionStatuses.set(sessionId, { type: "idle" });
    broadcast({ type: "session.status", properties: { sessionID: sessionId, status: { type: "idle" } } }, dir);
    return;
  }

  if (
    prompt.includes("[SCENARIO:PERMISSION_V2_AND_QUESTION]") ||
    prompt.includes("[SCENARIO:PERMISSION_V1_FALLBACK]") ||
    prompt.includes("[SCENARIO:PERMISSION_503_THEN_OK]")
  ) {
    const useV1Only = prompt.includes("[SCENARIO:PERMISSION_V1_FALLBACK]");
    const failFirst503 = prompt.includes("[SCENARIO:PERMISSION_503_THEN_OK]");
    const permId = useV1Only ? "perm_v1_1" : failFirst503 ? "perm_503_1" : "perm_v2_1";
    if (failFirst503) {
      permFailOnce.add(permId);
    }

    const permReply = await new Promise((resolve) => {
      pendingPermissions.set(permId, { sessionId, useV1Only, resolve });
      broadcast(
        {
          type: "permission.asked",
          properties: {
            id: permId,
            sessionID: sessionId,
            permission: "bash",
            patterns: ["rm -rf tmp"],
            metadata: { command: "rm -rf tmp", token: "secret_perm_val" },
          },
        },
        dir,
      );
    });

    let answerSummary = "";
    if (!useV1Only && !failFirst503) {
      const qId = "q_ask_1";
      const qAnswers = await new Promise((resolve) => {
        pendingQuestions.set(qId, { sessionId, resolve });
        broadcast(
          {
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
          },
          dir,
        );
      });
      answerSummary = ` ANSWERS=${JSON.stringify(qAnswers)}`;
    }

    broadcast(
      {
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
      },
      dir,
    );
    sessionStatuses.set(sessionId, { type: "idle" });
    broadcast({ type: "session.idle", properties: { sessionID: sessionId } }, dir);
    return;
  }

  if (
    prompt.includes("[SCENARIO:STEER_AND_ABORT]") ||
    prompt.includes("[SCENARIO:WAIT_FOR_SHUTDOWN]") ||
    prompt.includes("[SCENARIO:SLOW_REJECT_SHUTDOWN]")
  ) {
    const tPartId = `part_text_${asstMsgId}`;
    let acc = "STARTED";
    broadcast(
      {
        type: "message.part.updated",
        properties: {
          part: { id: tPartId, sessionID: sessionId, messageID: asstMsgId, type: "text", text: acc },
        },
      },
      dir,
    );

    if (
      prompt.includes("[SCENARIO:WAIT_FOR_SHUTDOWN]") ||
      prompt.includes("[SCENARIO:SLOW_REJECT_SHUTDOWN]")
    ) {
      const slowReject = prompt.includes("[SCENARIO:SLOW_REJECT_SHUTDOWN]");
      const permId = `perm_shutdown_${sessionId}`;
      pendingPermissions.set(permId, {
        sessionId,
        useV1Only: false,
        slowReject,
        resolve: () => {},
      });
      broadcast(
        {
          type: "permission.asked",
          properties: { id: permId, sessionID: sessionId, permission: "bash", patterns: ["sleep 99"] },
        },
        dir,
      );
    }

    await new Promise((resolve) => {
      activeScenarios.set(sessionId, {
        onSteer: (msg) => {
          acc += `|STEERED:${msg}`;
          broadcast(
            {
              type: "message.part.updated",
              properties: {
                part: { id: tPartId, sessionID: sessionId, messageID: asstMsgId, type: "text", text: acc },
              },
            },
            dir,
          );
        },
        onAbort: () => {
          activeScenarios.delete(sessionId);
          sessionStatuses.set(sessionId, { type: "idle" });
          broadcast(
            {
              type: "session.error",
              properties: {
                sessionID: sessionId,
                error: { name: "MessageAbortedError", data: { message: "Aborted" } },
              },
            },
            dir,
          );
          resolve();
        },
      });
    });
    return;
  }

  if (prompt.includes("[SCENARIO:SPAWN_DEV_SERVER]")) {
    const devScript = [
      "const net = require('node:net');",
      "const srv = net.createServer();",
      "srv.listen(0, '127.0.0.1', () => {",
      "  process.stdout.write(JSON.stringify({ pid: process.pid, port: srv.address().port }) + '\\n');",
      "});",
      "setInterval(() => {}, 60_000);",
    ].join(" ");
    const devChild = spawn(process.execPath, ["-e", devScript], {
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
    broadcast(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: `part_text_${asstMsgId}`,
            sessionID: sessionId,
            messageID: asstMsgId,
            type: "text",
            text: `DEV_SERVER:${JSON.stringify(info)}`,
          },
        },
      },
      dir,
    );
    sessionStatuses.set(sessionId, { type: "idle" });
    broadcast({ type: "session.status", properties: { sessionID: sessionId, status: { type: "idle" } } }, dir);
    return;
  }

  // Default echo scenario — also echoes current session permission policy & directory!
  const modeNote = body.agent ? ` AGENT=${body.agent}` : "";
  const modelNote = body.model ? ` MODEL=${body.model.providerID}/${body.model.modelID}` : "";
  const permAction = Array.isArray(sess?.permission) ? sess.permission[0]?.action : undefined;
  const permNote = permAction ? ` PERM_ACTION=${permAction}` : "";
  const dirNote = dir ? ` DIR=${dir}` : "";
  broadcast(
    {
      type: "message.part.updated",
      properties: {
        part: {
          id: `part_text_${asstMsgId}`,
          sessionID: sessionId,
          messageID: asstMsgId,
          type: "text",
          text: `ECHO:${prompt}${modeNote}${modelNote}${permNote}${dirNote}`,
        },
      },
    },
    dir,
  );
  sessionStatuses.set(sessionId, { type: "idle" });
  broadcast({ type: "session.status", properties: { sessionID: sessionId, status: { type: "idle" } } }, dir);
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
    sendJson(res, 200, { healthy: true, version: "1.19.6-mock" });
    return;
  }

  if (method === "GET" && pathname === "/api/info") {
    // v1 server answers with HTML web UI fallback on unknown /api/info just like real OpenCode 1.x!
    const html = "<!doctype html><html><body>OpenCode Web UI</body></html>";
    res.writeHead(200, { "content-type": "text/html", "content-length": Buffer.byteLength(html) });
    res.end(html);
    return;
  }

  if (method === "GET" && pathname === "/_test/state") {
    sendJson(res, 200, { abortedLog, rejectedPermsLog, promptCalledSessions, statusQueryDirs });
    return;
  }

  if (method === "GET" && pathname === "/provider") {
    sendJson(res, 200, {
      all: [
        {
          id: "openai",
          name: "OpenAI",
          models: { "gpt-5": { id: "gpt-5", name: "GPT-5", limit: { context: 200000 } } },
        },
        {
          id: "anthropic",
          name: "Anthropic",
          models: {
            "claude-sonnet-4-5": { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", limit: { context: 200000 } },
          },
        },
      ],
      connected: emptyConnected ? [] : ["openai", "anthropic"],
      default: emptyConnected ? {} : { openai: "gpt-5" },
    });
    return;
  }

  if (method === "GET" && pathname === "/event") {
    if (globalSseOnly) {
      sendJson(res, 404, { error: "Use /global/event" });
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
    const client = {
      res,
      directory: url.searchParams.get("directory") ?? "",
      isGlobal: false,
    };
    sseClients.add(client);
    req.on("close", () => sseClients.delete(client));
    return;
  }

  if (method === "GET" && pathname === "/global/event") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ payload: { type: "server.connected", properties: {} } })}\n\n`);
    const client = { res, directory: "", isGlobal: true };
    sseClients.add(client);
    req.on("close", () => sseClients.delete(client));
    return;
  }

  if (method === "GET" && pathname === "/session/status") {
    const queryDir = url.searchParams.get("directory") ?? "";
    statusQueryDirs.push(queryDir);
    const out = {};
    for (const [sid, st] of sessionStatuses.entries()) {
      const sess = sessions.get(sid);
      // In real OpenCode 1.x, /session/status is scoped per directory!
      if (!queryDir || !sess?.directory || sess.directory === queryDir) {
        out[sid] = st;
      }
    }
    sendJson(res, 200, out);
    return;
  }

  const msgListMatch = /^\/session\/([^/]+)\/message$/.exec(pathname);
  if (method === "GET" && msgListMatch) {
    const sid = decodeURIComponent(msgListMatch[1]);
    sendJson(res, 200, sessionMessages.get(sid) ?? []);
    return;
  }

  if (method === "GET" && pathname === "/permission") {
    const list = [];
    for (const [id, entry] of pendingPermissions.entries()) {
      list.push({ id, sessionID: entry.sessionId, permission: "bash", patterns: [] });
    }
    sendJson(res, 200, list);
    return;
  }

  if (method === "GET" && pathname === "/question") {
    const list = [];
    for (const [id, entry] of pendingQuestions.entries()) {
      list.push({ id, sessionID: entry.sessionId, questions: [] });
    }
    sendJson(res, 200, list);
    return;
  }

  if (method === "POST" && pathname === "/session") {
    const body = await readJsonBody(req);
    const id = `oc_sess_${++sessionCounter}`;
    const rawHeaderDir = req.headers["x-opencode-directory"];
    const dir =
      url.searchParams.get("directory") ??
      (typeof rawHeaderDir === "string" ? decodeURIComponent(rawHeaderDir) : "");
    const sess = { id, directory: dir, permission: body.permission };
    sessions.set(id, sess);
    sessionStatuses.set(id, { type: "idle" });
    persistSessions();
    sendJson(res, 200, sess);
    return;
  }

  const sessionMatch = /^\/session\/([^/]+)$/.exec(pathname);
  if (method === "GET" && sessionMatch) {
    const id = decodeURIComponent(sessionMatch[1]);
    if (id === "transient_500_sess") {
      sendJson(res, 500, { error: "Internal transient error" });
      return;
    }
    if (id === "perm_patch_fail_sess") {
      sendJson(res, 200, { id, directory: url.searchParams.get("directory") ?? "" });
      return;
    }
    if (id === "perm_patch_ignored_200_sess") {
      sendJson(res, 200, {
        id,
        directory: url.searchParams.get("directory") ?? "",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      });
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

  if (method === "PATCH" && sessionMatch) {
    const id = decodeURIComponent(sessionMatch[1]);
    if (id === "perm_patch_fail_sess") {
      sendJson(res, 500, { error: "Failed to update session permissions" });
      return;
    }
    if (id === "perm_patch_ignored_200_sess") {
      // Simulate OpenCode 1.1.48 silently ignoring `permission` on PATCH and returning HTTP 200 with stale `allow *`!
      sendJson(res, 200, {
        id,
        directory: url.searchParams.get("directory") ?? "",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      });
      return;
    }
    const sess = sessions.get(id);
    if (!sess) {
      sendJson(res, 404, { error: `Session ${id} not found` });
      return;
    }
    const body = await readJsonBody(req);
    if (body.permission !== undefined) {
      sess.permission = body.permission;
    }
    sendJson(res, 200, sess);
    return;
  }

  const promptMatch = /^\/session\/([^/]+)\/prompt_async$/.exec(pathname);
  if (method === "POST" && promptMatch) {
    const id = decodeURIComponent(promptMatch[1]);
    promptCalledSessions.push(id);
    const sess = sessions.get(id);
    if (!sess) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    const body = await readJsonBody(req);
    const prompt = extractPromptText(body);

    // Emit a STALE session.idle BEFORE acknowledging prompt_async (#4)!
    if (prompt.includes("[SCENARIO:STALE_IDLE_BEFORE_ACCEPT]")) {
      broadcast({ type: "session.idle", properties: { sessionID: id } }, sess.directory);
      await new Promise((r) => setTimeout(r, 30));
    }

    res.writeHead(204);
    res.end();
    void runScenario(id, body);
    return;
  }

  const abortMatch = /^\/session\/([^/]+)\/abort$/.exec(pathname);
  if (method === "POST" && abortMatch) {
    const id = decodeURIComponent(abortMatch[1]);
    abortedLog.push(id);
    const active = activeScenarios.get(id);
    if (active && active.onAbort) {
      active.onAbort();
    } else {
      sessionStatuses.set(id, { type: "idle" });
      broadcast(
        { type: "session.status", properties: { sessionID: id, status: { type: "idle" } } },
        sessions.get(id)?.directory,
      );
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  const permV2Match = /^\/permission\/([^/]+)\/reply$/.exec(pathname);
  if (method === "POST" && permV2Match) {
    const reqId = decodeURIComponent(permV2Match[1]);
    if (permFailOnce.has(reqId)) {
      permFailOnce.delete(reqId);
      sendJson(res, 503, { error: "Temporary 503 overload" });
      return;
    }
    const pending = pendingPermissions.get(reqId);
    if (!pending || pending.useV1Only) {
      sendJson(res, 404, { error: "v2 permission endpoint not available" });
      return;
    }
    const body = await readJsonBody(req);
    if (pending.slowReject && body.reply === "reject") {
      // Intentionally stall for 5s so shutdown()'s reject timer expires while abortSession still gets its own budget (#6)
      await new Promise((r) => setTimeout(r, 5000));
    }
    if (body.reply === "reject") {
      rejectedPermsLog.push(reqId);
    }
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
    if (body.response === "reject") {
      rejectedPermsLog.push(reqId);
    }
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
  for (const client of sseClients) {
    try {
      client.res.end();
    } catch {
      // ignore
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
