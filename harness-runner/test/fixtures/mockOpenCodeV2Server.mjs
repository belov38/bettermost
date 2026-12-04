#!/usr/bin/env node
import * as http from "node:http";

const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("opencode v2.4.3-mock\n");
  process.exit(0);
}

if (args[0] !== "serve") {
  process.stderr.write(`Unknown command: ${args.join(" ")}\n`);
  process.exit(2);
}

if (process.env.BETTERMOST_RUNNER_TOKEN) {
  process.stderr.write("FATAL: BETTERMOST_RUNNER_TOKEN leaked to mock OpenCode v2 server!\n");
  process.exit(99);
}

let hostname = "127.0.0.1";
let port = 0;
for (let i = 1; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--hostname" && args[i + 1]) hostname = args[++i];
  else if (arg.startsWith("--hostname=")) hostname = arg.slice("--hostname=".length);
  else if (arg === "--port" && args[i + 1]) port = Number(args[++i]);
  else if (arg.startsWith("--port=")) port = Number(arg.slice("--port=".length));
}

// OpenCode 2.x uses OPENCODE_PASSWORD!
const expectedPassword = process.env.OPENCODE_PASSWORD ?? "";
const expectedAuthHeader = expectedPassword
  ? `Basic ${Buffer.from(`opencode:${expectedPassword}`, "utf8").toString("base64")}`
  : "";

let sessionCounter = 0;
const sessions = new Map();
const activeSessions = new Set();
const sseClients = new Set();
const pendingPermissions = new Map();
const pendingForms = new Map();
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
      if (!raw.trim()) return resolve({});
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

async function runV2Scenario(sessionId, body) {
  const sess = sessions.get(sessionId);
  const text = typeof body.text === "string" ? body.text : "";
  const existing = activeScenarios.get(sessionId);
  if (existing && existing.onSteer) {
    existing.onSteer(text);
    return;
  }

  activeSessions.add(sessionId);
  broadcast({ type: "session.execution.started", data: { sessionID: sessionId } });

  if (text.includes("[SCENARIO:V2_MULTI_BLOCKS_AND_TYPED_FORM]")) {
    // 2 assistant messages using (assistantMessageID, ordinal) without props.id (#7)
    broadcast({
      type: "session.reasoning.delta",
      data: { sessionID: sessionId, assistantMessageID: "am_1", ordinal: 0, delta: "Reason1" },
    });
    broadcast({
      type: "session.reasoning.ended",
      data: { sessionID: sessionId, assistantMessageID: "am_1", ordinal: 0, text: "Reason1" },
    });
    broadcast({
      type: "session.text.delta",
      data: { sessionID: sessionId, assistantMessageID: "am_1", ordinal: 1, delta: "First" },
    });
    broadcast({
      type: "session.text.ended",
      data: { sessionID: sessionId, assistantMessageID: "am_1", ordinal: 1, text: "First" },
    });

    const permId = "v2_perm_session_scope";
    const permDecision = await new Promise((resolve) => {
      pendingPermissions.set(permId, { sessionId, resolve });
      broadcast({
        type: "permission.asked",
        data: { id: permId, sessionID: sessionId, action: "shell", resources: ["ls"] },
      });
    });

    const formId = "v2_typed_form_1";
    const formAnswer = await new Promise((resolve) => {
      pendingForms.set(formId, { sessionId, resolve });
      broadcast({
        type: "form.created",
        data: {
          sessionID: sessionId,
          form: {
            id: formId,
            sessionID: sessionId,
            fields: [
              { key: "confirm", type: "boolean", title: "Confirm", description: "Proceed?" },
              { key: "retries", type: "integer", title: "Retries", description: "Max retries" },
              { key: "ratio", type: "number", title: "Ratio", description: "Sampling ratio" },
              { key: "tags", type: "multiselect", title: "Tags", description: "Select tags" },
            ],
          },
        },
      });
    });

    broadcast({
      type: "session.reasoning.delta",
      data: { sessionID: sessionId, assistantMessageID: "am_2", ordinal: 0, delta: "Reason2" },
    });
    broadcast({
      type: "session.reasoning.ended",
      data: { sessionID: sessionId, assistantMessageID: "am_2", ordinal: 0, text: "Reason2" },
    });
    const secondText = `Second|PERM=${permDecision}|TYPED=${JSON.stringify(formAnswer)}`;
    broadcast({
      type: "session.text.delta",
      data: { sessionID: sessionId, assistantMessageID: "am_2", ordinal: 1, delta: secondText },
    });
    broadcast({
      type: "session.text.ended",
      data: { sessionID: sessionId, assistantMessageID: "am_2", ordinal: 1, text: secondText },
    });
    activeSessions.delete(sessionId);
    broadcast({ type: "session.execution.succeeded", data: { sessionID: sessionId } });
    return;
  }

  if (text.includes("[SCENARIO:V2_FULL]")) {
    broadcast({
      type: "session.reasoning.delta",
      data: { sessionID: sessionId, id: "r_1", delta: "Planning v2..." },
    });
    broadcast({
      type: "session.reasoning.ended",
      data: { sessionID: sessionId, id: "r_1", text: "Planning v2..." },
    });
    broadcast({
      type: "session.tool.input.started",
      data: { sessionID: sessionId, id: "t_1", name: "shell" },
    });
    broadcast({
      type: "session.tool.called",
      data: {
        sessionID: sessionId,
        id: "t_1",
        name: "shell",
        input: { command: "echo Bearer v2_secret_123" },
      },
    });
    broadcast({
      type: "session.tool.success",
      data: {
        sessionID: sessionId,
        id: "t_1",
        content: [{ type: "text", text: "ok Bearer v2_secret_123" }],
        metadata: { title: "Ran Bearer v2_secret_123" },
      },
    });

    const permId = "v2_perm_1";
    const permReply = await new Promise((resolve) => {
      pendingPermissions.set(permId, { sessionId, resolve });
      broadcast({
        type: "permission.asked",
        data: {
          id: permId,
          sessionID: sessionId,
          action: "shell",
          resources: ["rm -rf build"],
        },
      });
    });

    const formId = "v2_form_1";
    const formReply = await new Promise((resolve) => {
      pendingForms.set(formId, { sessionId, resolve });
      broadcast({
        type: "form.created",
        data: {
          sessionID: sessionId,
          form: {
            id: formId,
            sessionID: sessionId,
            fields: [
              {
                key: "env",
                type: "string",
                title: "Environment",
                description: "Choose deploy environment",
                options: [
                  { label: "Staging", value: "staging", description: "Staging env" },
                  { label: "Prod", value: "prod", description: "Production env" },
                ],
              },
            ],
          },
        },
      });
    });

    broadcast({
      type: "session.text.delta",
      data: {
        sessionID: sessionId,
        id: "txt_1",
        delta: `V2_OK PERM=${permReply} FORM=${JSON.stringify(formReply)} EFFECT=${sess?.permissions?.[0]?.effect ?? ""}`,
      },
    });
    broadcast({
      type: "session.step.ended",
      data: {
        sessionID: sessionId,
        id: "step_1",
        tokens: { input: 40, output: 15, reasoning: 5, cache: { read: 10, write: 0 } },
      },
    });
    broadcast({
      type: "session.step.ended",
      data: {
        sessionID: sessionId,
        id: "step_2",
        tokens: { input: 20, output: 10, reasoning: 3, cache: { read: 5, write: 0 } },
      },
    });
    activeSessions.delete(sessionId);
    broadcast({ type: "session.execution.succeeded", data: { sessionID: sessionId } });
    return;
  }

  broadcast({
    type: "session.text.delta",
    data: {
      sessionID: sessionId,
      id: "txt_echo",
      delta: `V2_ECHO:${text} AGENT=${sess?.agent ?? ""} MODEL=${sess?.model ? `${sess.model.providerID}/${sess.model.id}` : ""} EFFECT=${sess?.permissions?.[0]?.effect ?? ""}`,
    },
  });
  activeSessions.delete(sessionId);
  broadcast({ type: "session.execution.succeeded", data: { sessionID: sessionId } });
}

const server = http.createServer(async (req, res) => {
  if (expectedAuthHeader && req.headers.authorization !== expectedAuthHeader) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  const url = new URL(req.url ?? "/", `http://${hostname}:${port}`);
  const pathname = url.pathname;
  const method = req.method ?? "GET";

  // OpenCode 2.x returns HTML for /global/health (web UI fallback) and JSON for /api/info!
  if (method === "GET" && pathname === "/global/health") {
    const html = "<!doctype html><html><body>OpenCode 2 Web UI</body></html>";
    res.writeHead(200, { "content-type": "text/html", "content-length": Buffer.byteLength(html) });
    res.end(html);
    return;
  }

  if (method === "GET" && pathname === "/api/info") {
    sendJson(res, 200, { version: "2.4.3-mock", pid: process.pid });
    return;
  }

  if (method === "GET" && pathname === "/api/model") {
    sendJson(res, 200, {
      location: { directory: process.cwd() },
      data: [
        {
          id: "gpt-5-fast",
          modelID: "gpt-5",
          providerID: "openai",
          name: "GPT-5 Fast",
          enabled: true,
          capabilities: { reasoning: true },
          limit: { context: 200000, output: 16384 },
        },
      ],
    });
    return;
  }

  if (method === "GET" && pathname === "/api/event") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (method === "GET" && pathname === "/api/session/active") {
    const data = {};
    for (const sid of activeSessions) {
      data[sid] = { type: "running" };
    }
    sendJson(res, 200, { data });
    return;
  }

  if (method === "POST" && pathname === "/api/session") {
    const body = await readJsonBody(req);
    const id = `ses_v2_${++sessionCounter}`;
    const sess = {
      id,
      directory: body.location?.directory ?? "",
      permissions: body.permissions ?? [],
      agent: body.agent ?? "build",
      model: body.model ?? null,
    };
    sessions.set(id, sess);
    sendJson(res, 200, { data: sess });
    return;
  }

  const sessMatch = /^\/api\/session\/([^/]+)$/.exec(pathname);
  if (method === "GET" && sessMatch) {
    const id = decodeURIComponent(sessMatch[1]);
    const sess = sessions.get(id);
    if (!sess) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    sendJson(res, 200, { data: sess });
    return;
  }

  if (method === "PATCH" && sessMatch) {
    const id = decodeURIComponent(sessMatch[1]);
    const sess = sessions.get(id);
    if (!sess) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    const body = await readJsonBody(req);
    if (body.permissions !== undefined) {
      sess.permissions = body.permissions;
    }
    res.writeHead(204);
    res.end();
    return;
  }

  const agentMatch = /^\/api\/session\/([^/]+)\/agent$/.exec(pathname);
  if (method === "POST" && agentMatch) {
    const sess = sessions.get(decodeURIComponent(agentMatch[1]));
    if (!sess) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    const body = await readJsonBody(req);
    sess.agent = body.agent;
    res.writeHead(204);
    res.end();
    return;
  }

  const modelMatch = /^\/api\/session\/([^/]+)\/model$/.exec(pathname);
  if (method === "POST" && modelMatch) {
    const sess = sessions.get(decodeURIComponent(modelMatch[1]));
    if (!sess) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    const body = await readJsonBody(req);
    sess.model = body.model;
    res.writeHead(204);
    res.end();
    return;
  }

  const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(pathname);
  if (method === "POST" && promptMatch) {
    const id = decodeURIComponent(promptMatch[1]);
    if (!sessions.has(id)) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    const body = await readJsonBody(req);
    sendJson(res, 200, { data: { id: `inbox_${Date.now()}` } });
    void runV2Scenario(id, body);
    return;
  }

  const intMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(pathname);
  if (method === "POST" && intMatch) {
    const id = decodeURIComponent(intMatch[1]);
    activeSessions.delete(id);
    broadcast({ type: "session.execution.interrupted", data: { sessionID: id } });
    sendJson(res, 200, { ok: true });
    return;
  }

  const permListMatch = /^\/api\/session\/([^/]+)\/permission$/.exec(pathname);
  if (method === "GET" && permListMatch) {
    const sid = decodeURIComponent(permListMatch[1]);
    const list = [];
    for (const [id, entry] of pendingPermissions.entries()) {
      if (entry.sessionId === sid) list.push({ id, sessionID: sid, action: "shell", resources: [] });
    }
    sendJson(res, 200, { data: list });
    return;
  }

  const permReplyMatch = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(pathname);
  if (method === "POST" && permReplyMatch) {
    const reqId = decodeURIComponent(permReplyMatch[2]);
    const pending = pendingPermissions.get(reqId);
    if (!pending) {
      sendJson(res, 404, { error: "Permission not found" });
      return;
    }
    const body = await readJsonBody(req);
    pendingPermissions.delete(reqId);
    pending.resolve(body.decision);
    res.writeHead(204);
    res.end();
    return;
  }

  const msgListMatch = /^\/api\/session\/([^/]+)\/message$/.exec(pathname);
  if (method === "GET" && msgListMatch) {
    sendJson(res, 200, { data: [], cursor: { previous: null, next: null } });
    return;
  }

  const formListMatch = /^\/api\/session\/([^/]+)\/form$/.exec(pathname);
  if (method === "GET" && formListMatch) {
    const sid = decodeURIComponent(formListMatch[1]);
    const list = [];
    for (const [id, entry] of pendingForms.entries()) {
      if (entry.sessionId === sid) list.push({ id, sessionID: sid, fields: [] });
    }
    sendJson(res, 200, { data: list });
    return;
  }

  const formReplyMatch = /^\/api\/session\/([^/]+)\/form\/([^/]+)\/reply$/.exec(pathname);
  if (method === "POST" && formReplyMatch) {
    const formId = decodeURIComponent(formReplyMatch[2]);
    const pending = pendingForms.get(formId);
    if (!pending) {
      sendJson(res, 404, { error: "Form not found" });
      return;
    }
    const body = await readJsonBody(req);
    pendingForms.delete(formId);
    pending.resolve(body.answer);
    res.writeHead(204);
    res.end();
    return;
  }

  const formCancelMatch = /^\/api\/session\/([^/]+)\/form\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && formCancelMatch) {
    const formId = decodeURIComponent(formCancelMatch[2]);
    const pending = pendingForms.get(formId);
    if (pending) {
      pendingForms.delete(formId);
      pending.resolve({ cancelled: true });
    }
    res.writeHead(204);
    res.end();
    return;
  }

  sendJson(res, 404, { error: `Unhandled v2 route ${method} ${pathname}` });
});

server.listen(port, hostname, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  process.stdout.write(`server listening on http://${hostname}:${actualPort}\n`);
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
