import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import type { AgentProviderInstance, RunnerFrame, ServerFrame } from "../src/protocol/types.js";
import { RunnerWsClient } from "../src/transport/wsClient.js";

function sampleProvider(): AgentProviderInstance {
  return {
    driver_kind: "codex",
    instance_key: "default",
    display_name: "Codex",
    enabled: true,
    status: "ready",
    version: "0.42.0",
    auth_status: "authenticated",
    capabilities: {
      supports_steer: true,
      supports_interrupt: true,
      supports_plan_mode: true,
      supports_approvals: true,
      supports_user_input: true,
      supports_reasoning: true,
      supports_resume: true,
      supports_attachments: false,
      runtime_modes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
      interaction_modes: ["default", "plan"],
    },
    models: [{ id: "gpt-5-codex", display_name: "GPT-5 Codex", is_default: true }],
    update_at: 1733270000000,
  };
}

interface MockServer {
  url: string;
  close: () => Promise<void>;
  connections: WebSocket[];
  headers: IncomingMessage["headers"][];
  received: RunnerFrame[];
  waitForFrames: (predicate: (frames: RunnerFrame[]) => boolean, timeoutMs?: number) => Promise<void>;
  sendToLatest: (frame: ServerFrame) => void;
}

async function startMockWsServer(): Promise<MockServer> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const address = wss.address();
  if (!address || typeof address === "string") {
    throw new Error("Unexpected address");
  }

  const connections: WebSocket[] = [];
  const headers: IncomingMessage["headers"][] = [];
  const received: RunnerFrame[] = [];
  const waiters: Array<() => void> = [];

  wss.on("connection", (ws, req) => {
    connections.push(ws);
    headers.push(req.headers);
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString("utf8")) as RunnerFrame);
      for (const notify of waiters) notify();
    });
  });

  return {
    url: `ws://127.0.0.1:${address.port}/api/v4/harness/runner/ws`,
    connections,
    headers,
    received,
    waitForFrames: (predicate, timeoutMs = 4000) =>
      new Promise<void>((resolve, reject) => {
        if (predicate(received)) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for frames (got ${received.length})`));
        }, timeoutMs);
        const check = () => {
          if (predicate(received)) {
            clearTimeout(timer);
            const idx = waiters.indexOf(check);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve();
          }
        };
        waiters.push(check);
      }),
    sendToLatest: (frame) => {
      const ws = connections.at(-1);
      if (!ws) throw new Error("No connected client");
      ws.send(JSON.stringify(frame));
    },
    close: async () => {
      for (const ws of connections) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

describe("RunnerWsClient", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("authenticates with Bearer token, sends runner.hello and periodic runner.heartbeat, and dispatches server frames", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const serverCommands: ServerFrame[] = [];
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok_super_secret",
      environmentId: "env_123",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "runner-env-123-0",
      heartbeatMs: 80,
      reconnectBaseMs: 30,
      reconnectMaxMs: 100,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: ["run_active"], loadedThreadIds: ["th_1"] }),
      onServerFrame: async (frame) => {
        serverCommands.push(frame);
      },
    });
    cleanups.push(() => client.stop());

    client.start();

    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    expect(server.headers[0]?.authorization).toBe("Bearer tok_super_secret");
    expect(server.headers[0]?.["x-bettermost-environment-id"]).toBe("env_123");

    const hello = server.received.find((f) => f.type === "runner.hello")!;
    if (hello.type === "runner.hello") {
      expect(hello.payload.protocol_version).toBe(1);
      expect(hello.payload.environment_id).toBe("env_123");
      expect(hello.payload.providers).toHaveLength(1);
      expect(hello.payload.providers[0]?.driver_kind).toBe("codex");
    }

    // Acknowledge hello and send a server command
    server.sendToLatest({
      id: "srv_ack_1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello.id, acked_runs: [] },
    });
    server.sendToLatest({
      id: "srv_cmd_1",
      type: "server.interrupt_turn",
      ts: Date.now(),
      payload: { run_id: "run_active", thread_id: "th_1", reason: "user_stop" },
    });

    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.heartbeat"));
    const hb = server.received.find((f) => f.type === "runner.heartbeat")!;
    if (hb.type === "runner.heartbeat") {
      expect(hb.payload.active_run_ids).toEqual(["run_active"]);
      expect(hb.payload.loaded_thread_ids).toEqual(["th_1"]);
    }

    expect(serverCommands).toHaveLength(1);
    expect(serverCommands[0]?.type).toBe("server.interrupt_turn");
  });

  it("buffers unacked run events across disconnect, aligns on acked_runs, replays seq > last_acked_seq, and preserves monotonic seq", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 30,
      reconnectMaxMs: 80,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: ["run_1"], loadedThreadIds: ["th_1"] }),
      onServerFrame: async () => {},
    });
    cleanups.push(() => client.stop());

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const firstHello = server.received[0]!;
    server.sendToLatest({
      id: "ack_hello_1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: firstHello.id, acked_runs: [] },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Send 3 events for run_1; server only acks seq 1 before connection drops!
    client.sendRunEvent({ kind: "run.started", thread_id: "th_1", run_id: "run_1", data: {} });
    client.sendRunEvent({ kind: "text.delta", thread_id: "th_1", run_id: "run_1", data: { delta: "A" } });
    client.sendRunEvent({ kind: "text.delta", thread_id: "th_1", run_id: "run_1", data: { delta: "B" } });

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.event").length === 3,
    );

    server.sendToLatest({
      id: "ack_seq_1",
      type: "server.ack",
      ts: Date.now(),
      payload: { run_id: "run_1", ack_seq: 1 },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Drop the socket
    server.connections[0]!.terminate();

    // Emit seq 4 while disconnected!
    client.sendRunEvent({ kind: "text.delta", thread_id: "th_1", run_id: "run_1", data: { delta: "C" } });

    // Wait for reconnect + second runner.hello
    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 2,
    );
    const secondHello = server.received.filter((f) => f.type === "runner.hello")[1]!;
    expect(secondHello.type).toBe("runner.hello");
    if (secondHello.type === "runner.hello") {
      expect(secondHello.payload.active_runs).toEqual([{ run_id: "run_1", last_seq: 4 }]);
    }

    const beforeReplayCount = server.received.length;
    // Server says it already persisted up to seq 2 (so client must replay ONLY seq 3 and seq 4)
    server.sendToLatest({
      id: "ack_hello_2",
      type: "server.ack",
      ts: Date.now(),
      payload: {
        ref_id: secondHello.id,
        acked_runs: [{ run_id: "run_1", last_acked_seq: 2 }],
      },
    });

    await server.waitForFrames((frames) => frames.length >= beforeReplayCount + 2);
    const replayed = server.received.slice(beforeReplayCount).filter((f) => f.type === "runner.event");
    expect(replayed.map((f) => f.seq)).toEqual([3, 4]);
    expect(replayed.map((f) => (f.type === "runner.event" ? f.payload.data.delta : null))).toEqual([
      "B",
      "C",
    ]);

    // Next event continues monotonically at seq 5 (never resets to 1)
    client.sendRunEvent({ kind: "text.delta", thread_id: "th_1", run_id: "run_1", data: { delta: "D" } });
    await server.waitForFrames(
      (frames) => frames.some((f) => f.type === "runner.event" && f.seq === 5),
    );
  });

  it("keeps unacked terminal run frames for replay across reconnect and evicts once acked", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 30,
      reconnectMaxMs: 80,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
    });
    cleanups.push(() => client.stop());

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    server.sendToLatest({
      id: "ack_h1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: server.received[0]!.id, acked_runs: [] },
    });
    await new Promise((r) => setTimeout(r, 20));

    client.sendRunEvent({ kind: "run.started", thread_id: "th_1", run_id: "run_term", data: {} });
    client.sendRunEvent({ kind: "run.completed", thread_id: "th_1", run_id: "run_term", data: {} });

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.event").length === 2,
    );

    // Server acks seq 1, then drops before acking terminal seq 2
    server.sendToLatest({
      id: "ack_1",
      type: "server.ack",
      ts: Date.now(),
      payload: { run_id: "run_term", ack_seq: 1 },
    });
    await new Promise((r) => setTimeout(r, 20));
    server.connections[0]!.terminate();

    // Reconnect #2 must still report run_term in active_runs with last_seq: 2
    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 2,
    );
    const hello2 = server.received.filter((f) => f.type === "runner.hello")[1]!;
    if (hello2.type === "runner.hello") {
      expect(hello2.payload.active_runs).toEqual([{ run_id: "run_term", last_seq: 2 }]);
    }

    const beforeReplay = server.received.length;
    server.sendToLatest({
      id: "ack_h2",
      type: "server.ack",
      ts: Date.now(),
      payload: {
        ref_id: hello2.id,
        acked_runs: [{ run_id: "run_term", last_acked_seq: 1 }],
      },
    });
    await server.waitForFrames((frames) => frames.length >= beforeReplay + 1);
    const replayedTerm = server.received[beforeReplay]!;
    expect(replayedTerm.seq).toBe(2);
    expect(replayedTerm.type === "runner.event" && replayedTerm.payload.kind).toBe("run.completed");

    // Server now acks seq 2 -> terminal run must be evicted
    server.sendToLatest({
      id: "ack_2",
      type: "server.ack",
      ts: Date.now(),
      payload: { run_id: "run_term", ack_seq: 2 },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Drop again -> reconnect #3 must NOT report run_term in active_runs
    server.connections[1]!.terminate();
    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 3,
    );
    const hello3 = server.received.filter((f) => f.type === "runner.hello")[2]!;
    if (hello3.type === "runner.hello") {
      expect(hello3.payload.active_runs).toEqual([]);
    }
  });
});
