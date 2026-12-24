import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import type {
  AgentProviderInstance,
  RunnerFrame,
  ServerAckPayload,
  ServerFrame,
} from "../src/protocol/types.js";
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
      for (const notify of [...waiters]) notify();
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

function makeAckWaiter() {
  const acks: ServerAckPayload[] = [];
  const waiters: Array<() => void> = [];
  return {
    acks,
    onAck: (payload: ServerAckPayload) => {
      acks.push(payload);
      for (const w of [...waiters]) w();
    },
    waitForAck: (predicate: (acks: ServerAckPayload[]) => boolean, timeoutMs = 4000) =>
      new Promise<void>((resolve, reject) => {
        if (predicate(acks)) {
          resolve();
          return;
        }
        const timer = setTimeout(() => reject(new Error("Timed out waiting for ACK")), timeoutMs);
        const check = () => {
          if (predicate(acks)) {
            clearTimeout(timer);
            const idx = waiters.indexOf(check);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve();
          }
        };
        waiters.push(check);
      }),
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
    const ackWaiter = makeAckWaiter();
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
      onAck: ackWaiter.onAck,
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
    }

    server.sendToLatest({
      id: "srv_ack_1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello.id, acked_runs: [] },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === hello.id));
    expect(client.isConnected()).toBe(true);

    server.sendToLatest({
      id: "srv_cmd_1",
      type: "server.interrupt_turn",
      ts: Date.now(),
      payload: { run_id: "run_active", thread_id: "th_1", reason: "user_stop" },
    });

    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.heartbeat"));
    expect(serverCommands).toHaveLength(1);
    expect(serverCommands[0]?.type).toBe("server.interrupt_turn");
  });

  it("buffers unacked run events across disconnect, aligns on acked_runs, replays seq > last_acked_seq deterministically", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: ["run_1"], loadedThreadIds: ["th_1"] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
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
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === firstHello.id));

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
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.run_id === "run_1" && a.ack_seq === 1));

    server.connections[0]!.terminate();

    // Emit seq 4 while disconnected
    client.sendRunEvent({ kind: "text.delta", thread_id: "th_1", run_id: "run_1", data: { delta: "C" } });

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 2,
    );
    const secondHello = server.received.filter((f) => f.type === "runner.hello")[1]!;
    if (secondHello.type === "runner.hello") {
      expect(secondHello.payload.active_runs).toEqual([{ run_id: "run_1", last_seq: 4, last_acked_seq: 1 }]);
    }

    const beforeReplayCount = server.received.length;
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

    client.sendRunEvent({ kind: "text.delta", thread_id: "th_1", run_id: "run_1", data: { delta: "D" } });
    await server.waitForFrames(
      (frames) => frames.some((f) => f.type === "runner.event" && f.seq === 5),
    );
  });

  it("resends an undelivered steer until the server confirms it", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());
    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
    });
    cleanups.push(() => client.stop());
    const ofType = (type: string) => server.received.filter((f) => f.type === type);
    const ack = (refId: string, error?: string) =>
      server.sendToLatest({
        id: `ack_${refId}`,
        type: "server.ack",
        ts: Date.now(),
        payload: { ref_id: refId, ...(error ? { error } : {}) },
      });
    const connect = async (n: number) => {
      await server.waitForFrames(() => ofType("runner.hello").length === n);
      const helloId = ofType("runner.hello")[n - 1]!.id;
      ack(helloId);
      // Replay starts when the client handles this confirmation.
      await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === helloId));
    };

    // Sent while offline. None may be dropped, however many there are.
    for (let i = 0; i < 300; i++) {
      client.sendRunlessEvent({ kind: "steer.undelivered", thread_id: "th_1", data: { steer_id: `post_${i}` } });
    }
    client.start();
    await connect(1);
    await server.waitForFrames(() => ofType("runner.event").length === 300);
    const [first, ...others] = ofType("runner.event").map((f) => f.id);
    const id = first!;
    others.forEach((other) => ack(other));
    await new Promise((r) => setTimeout(r, 100));
    server.received.length = 0;

    // The connection drops before the confirmation, then the server fails to save it once.
    server.connections[0]!.terminate();
    await connect(1);
    await server.waitForFrames(() => ofType("runner.event").length === 1);
    ack(id, "event processing failed");
    await server.waitForFrames(() => ofType("runner.event").length === 2);
    expect(new Set(ofType("runner.event").map((f) => f.id))).toEqual(new Set([id]));

    ack(id);
    await new Promise((r) => setTimeout(r, 30));
    server.connections[1]!.terminate();
    await connect(2);
    client.sendRunlessEvent({ kind: "title.generated", thread_id: "th_1", data: { title: "T" } });
    await server.waitForFrames(() =>
      ofType("runner.event").some((f) => f.type === "runner.event" && f.payload.kind === "title.generated"),
    );
    expect(ofType("runner.event")).toHaveLength(3);
  });

  it("repeats an undelivered steer when the server's reply to it is lost", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 40,
      reconnectMaxMs: 400,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
    });
    cleanups.push(() => client.stop());
    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    server.sendToLatest({ id: "a", type: "server.ack", ts: Date.now(), payload: { ref_id: server.received[0]!.id } });
    client.sendRunlessEvent({ kind: "steer.undelivered", thread_id: "th_1", data: { steer_id: "post_1" } });
    const events = () => server.received.filter((f) => f.type === "runner.event");
    await server.waitForFrames(() => events().length >= 2);
    expect(events()[1]!.id).toBe(events()[0]!.id);

    // A reported failure waits for its own retry, or an outage would use up the retries early.
    const ref_id = events()[0]!.id;
    // Several copies can fail at once, and that is still one failure.
    for (let i = 0; i < 5; i++) {
      server.sendToLatest({ id: `b${i}`, type: "server.ack", ts: Date.now(), payload: { ref_id, error: "event processing failed" } });
    }
    await new Promise((r) => setTimeout(r, 60));
    const sent = events().length;
    await new Promise((r) => setTimeout(r, 150));
    expect(events()).toHaveLength(sent);
    await server.waitForFrames(() => events().length > sent);
  });

  it("keeps unacked terminal run frames for replay across reconnect and evicts once acked", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
    });
    cleanups.push(() => client.stop());

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const h1 = server.received[0]!;
    server.sendToLatest({
      id: "ack_h1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: h1.id, acked_runs: [] },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === h1.id));

    client.sendRunEvent({ kind: "run.started", thread_id: "th_1", run_id: "run_term", data: {} });
    client.sendRunEvent({ kind: "run.completed", thread_id: "th_1", run_id: "run_term", data: {} });

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.event").length === 2,
    );

    server.sendToLatest({
      id: "ack_1",
      type: "server.ack",
      ts: Date.now(),
      payload: { run_id: "run_term", ack_seq: 1 },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.run_id === "run_term" && a.ack_seq === 1));
    server.connections[0]!.terminate();

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 2,
    );
    const hello2 = server.received.filter((f) => f.type === "runner.hello")[1]!;
    if (hello2.type === "runner.hello") {
      expect(hello2.payload.active_runs).toEqual([{ run_id: "run_term", last_seq: 2, last_acked_seq: 1 }]);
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

    server.sendToLatest({
      id: "ack_2",
      type: "server.ack",
      ts: Date.now(),
      payload: { run_id: "run_term", ack_seq: 2 },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.run_id === "run_term" && a.ack_seq === 2));

    server.connections[1]!.terminate();
    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 3,
    );
    const hello3 = server.received.filter((f) => f.type === "runner.hello")[2]!;
    if (hello3.type === "runner.hello") {
      expect(hello3.payload.active_runs).toEqual([]);
    }
  });

  it("reconnects when runner.hello ACK times out or returns a protocol error", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      helloAckTimeoutMs: 80,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
    });
    cleanups.push(() => client.stop());

    client.start();

    // Connection 1: server never sends hello ACK -> helloAckTimeoutMs must close & reconnect
    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 2,
    );
    expect(client.isConnected()).toBe(false);

    // Connection 2: server replies with error in server.ack -> must NOT mark connected, must reconnect!
    const hello2 = server.received.filter((f) => f.type === "runner.hello")[1]!;
    server.sendToLatest({
      id: "ack_err",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello2.id, error: "protocol_version_mismatch" },
    });

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 3,
    );
    expect(client.isConnected()).toBe(false);

    // Connection 3: valid ACK succeeds
    const hello3 = server.received.filter((f) => f.type === "runner.hello")[2]!;
    server.sendToLatest({
      id: "ack_ok",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello3.id, acked_runs: [] },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === hello3.id && !a.error));
    expect(client.isConnected()).toBe(true);
  });

  it("never mutates or duplicates already-sent live deltas when byte budget pressure occurs", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      // Tight budget so subsequent live deltas trigger coalescing checks while previous deltas are unacked!
      maxBufferedBytes: 512,
      terminalReserveBytes: 200,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: ["run_live"], loadedThreadIds: ["th_1"] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
    });
    cleanups.push(() => client.stop());

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const hello = server.received[0]!;
    server.sendToLatest({
      id: "ack_h_live",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello.id, acked_runs: [] },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === hello.id));

    client.sendRunEvent({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_live",
      data: { native_item_id: "m1", delta: "A" },
    });
    client.sendRunEvent({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_live",
      data: { native_item_id: "m1", delta: "B" },
    });
    client.sendRunEvent({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_live",
      data: { native_item_id: "m1", delta: "C" },
    });

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.event").length === 3,
    );

    const deltas = server.received
      .filter((f) => f.type === "runner.event")
      .map((f) => String(f.payload.data.delta));
    expect(deltas).toEqual(["A", "B", "C"]);
  });

  it("enforces global maxBufferedBytes across terminal runs via FIFO eviction and preserves offline request.opened over deltas", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const warnings: string[] = [];
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      maxBufferedBytes: 512,
      terminalReserveBytes: 200,
      terminalAckTtlMs: 60_000,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
      log: (level, msg) => {
        if (level === "warn") warnings.push(msg);
      },
    });
    cleanups.push(() => client.stop());

    // 1. Push 8 unacked terminal runs while offline -> total buffered bytes MUST stay <= 512!
    for (let i = 0; i < 8; i++) {
      client.sendRunEvent({
        kind: "run.completed",
        thread_id: "th_1",
        run_id: `run_term_${i}`,
        data: {},
      });
    }
    expect(client.getBufferedBytes()).toBeLessThanOrEqual(512);
    expect(warnings.some((w) => /evicted/i.test(w))).toBe(true);

    // 2. Push deltas followed by critical request.opened while offline -> request.opened MUST NOT be dropped!
    for (let i = 0; i < 5; i++) {
      client.sendRunEvent({
        kind: "text.delta",
        thread_id: "th_req",
        run_id: "run_req_crit",
        data: { native_item_id: "m1", delta: `delta-${i}-` },
      });
    }
    client.sendRunEvent({
      kind: "request.opened",
      thread_id: "th_req",
      run_id: "run_req_crit",
      data: { native_request_id: "call_1", kind: "approval", payload: {} },
    });

    expect(client.getBufferedBytes()).toBeLessThanOrEqual(512);

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const hello = server.received[0]!;
    const beforeReplay = server.received.length;
    server.sendToLatest({
      id: "ack_crit",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello.id, acked_runs: [] },
    });

    await server.waitForFrames((frames) =>
      frames
        .slice(beforeReplay)
        .some((f) => f.type === "runner.event" && f.payload.kind === "request.opened"),
    );
    const reqEvent = server.received
      .slice(beforeReplay)
      .find((f) => f.type === "runner.event" && f.payload.kind === "request.opened");
    expect(reqEvent?.type === "runner.event" && reqEvent.payload.data.native_request_id).toBe(
      "call_1",
    );
  });

  it("coalesces offline unsent deltas under maxBufferedBytes pressure without losing text", async () => {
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
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      maxBufferedBytes: 1_200,
      terminalReserveBytes: 350,
      terminalAckTtlMs: 60_000,
      maxWsBufferedAmountBytes: 128,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
    });
    cleanups.push(() => client.stop());

    for (let i = 0; i < 10; i++) {
      client.sendRunEvent({
        kind: "text.delta",
        thread_id: "th_1",
        run_id: "run_coal",
        data: { native_item_id: "m1", delta: `chunk${i}-` },
      });
    }
    client.sendRunEvent({
      kind: "run.completed",
      thread_id: "th_1",
      run_id: "run_coal",
      data: {},
    });

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const hello1 = server.received[0]!;
    const beforeReplay = server.received.length;
    server.sendToLatest({
      id: "ack_h1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello1.id, acked_runs: [] },
    });

    await server.waitForFrames((frames) =>
      frames
        .slice(beforeReplay)
        .some((f) => f.type === "runner.event" && f.payload.kind === "run.completed"),
    );

    const replayed = server.received.slice(beforeReplay).filter((f) => f.type === "runner.event");
    const combinedText = replayed
      .filter((f) => f.payload.kind === "text.delta")
      .map((f) => String(f.payload.data.delta))
      .join("");
    expect(combinedText).toBe("chunk0-chunk1-chunk2-chunk3-chunk4-chunk5-chunk6-chunk7-chunk8-chunk9-");
    expect(replayed.length).toBeLessThan(11);
    expect(replayed.at(-1)?.payload.kind).toBe("run.completed");
  });

  it("expires unacknowledged terminal runs past terminalAckTtlMs with a warning", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const warnings: string[] = [];
    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      terminalAckTtlMs: 40,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
      log: (level, msg) => {
        if (level === "warn") warnings.push(msg);
      },
    });
    cleanups.push(() => client.stop());

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const h1 = server.received[0]!;
    server.sendToLatest({
      id: "ack_ttl_1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: h1.id, acked_runs: [] },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === h1.id));

    client.sendRunEvent({
      kind: "run.completed",
      thread_id: "th_1",
      run_id: "run_ttl",
      data: {},
    });
    await server.waitForFrames((frames) =>
      frames.some((f) => f.type === "runner.event" && f.payload.run_id === "run_ttl"),
    );

    // Wait past terminalAckTtlMs without ACKing, then drop socket
    await new Promise((r) => setTimeout(r, 60));
    server.connections[0]!.terminate();

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 2,
    );
    const hello2 = server.received.filter((f) => f.type === "runner.hello")[1]!;
    if (hello2.type === "runner.hello") {
      expect(hello2.payload.active_runs).toEqual([]);
    }
    expect(warnings.some((w) => /expired/i.test(w))).toBe(true);
  });

  it("never lets a delta evict another run's undelivered terminal event", async () => {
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
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      maxBufferedBytes: 512,
      terminalReserveBytes: 200,
      terminalAckTtlMs: 60_000,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
    });
    cleanups.push(() => client.stop());

    // Offline: buffer run_a's terminal event, then push oversized deltas for run_b.
    // run_a's run.completed MUST NOT be evicted by run_b's deltas!
    client.sendRunEvent({
      kind: "run.completed",
      thread_id: "th_a",
      run_id: "run_a",
      data: {},
    });
    for (let i = 0; i < 4; i++) {
      client.sendRunEvent({
        kind: "text.delta",
        thread_id: "th_b",
        run_id: "run_b",
        data: { native_item_id: "m1", delta: "x".repeat(180) },
      });
    }

    expect(client.getBufferedBytes()).toBeLessThanOrEqual(512);

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const hello = server.received[0]!;
    const beforeReplay = server.received.length;
    server.sendToLatest({
      id: "ack_pres_a",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello.id, acked_runs: [] },
    });

    await server.waitForFrames((frames) =>
      frames
        .slice(beforeReplay)
        .some(
          (f) =>
            f.type === "runner.event" &&
            f.payload.run_id === "run_a" &&
            f.payload.kind === "run.completed",
        ),
    );
  });

  it("preserves an offline terminal frame when critical non-terminal frames consume the full byte budget", async () => {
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
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      maxBufferedBytes: 512,
      terminalReserveBytes: 200,
      terminalAckTtlMs: 60_000,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: [], loadedThreadIds: [] }),
      onServerFrame: async () => {},
    });
    cleanups.push(() => client.stop());

    // Fill the entire 512-byte budget with critical non-terminal frames, then emit run_c's terminal event.
    // run_c's run.completed MUST shed earlier non-terminal frames so the server is never left waiting!
    client.sendRunEvent({
      kind: "item.upsert",
      thread_id: "th_c",
      run_id: "run_c",
      data: { native_item_id: "i1", summary: "y".repeat(260) },
    });
    client.sendRunEvent({
      kind: "run.completed",
      thread_id: "th_c",
      run_id: "run_c",
      data: {},
    });

    expect(client.getBufferedBytes()).toBeLessThanOrEqual(512);

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const hello = server.received[0]!;
    const beforeReplay = server.received.length;
    server.sendToLatest({
      id: "ack_pres_c",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello.id, acked_runs: [] },
    });

    await server.waitForFrames((frames) =>
      frames
        .slice(beforeReplay)
        .some(
          (f) =>
            f.type === "runner.event" &&
            f.payload.run_id === "run_c" &&
            f.payload.kind === "run.completed",
        ),
    );
  });

  it("does not duplicate deltas when socket backpressure pauses replay during coalescing", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      maxBufferedBytes: 512,
      terminalReserveBytes: 200,
      maxWsBufferedAmountBytes: 1,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: ["run_bp"], loadedThreadIds: ["th_1"] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
    });
    cleanups.push(() => client.stop());

    // Queue delta A offline, start and pause replay on a simulated backpressured socket
    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const hello = server.received[0]!;

    // Buffer A before hello ACK so flushPendingFrames picks it up
    client.sendRunEvent({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_bp",
      data: { native_item_id: "m1", delta: "A" },
    });

    // Simulate backpressure on the underlying socket during waitForDrain()
    const rawWs = (client as unknown as { ws: { bufferedAmount: number } }).ws;
    let fakeBuffered = 100;
    Object.defineProperty(rawWs, "bufferedAmount", {
      configurable: true,
      get: () => fakeBuffered,
    });

    server.sendToLatest({
      id: "ack_bp",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello.id, acked_runs: [] },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === hello.id));

    // While replay is blocked inside waitForDrain(), enqueue B and C so coalescing merges A+B+C -> "ABC"
    client.sendRunEvent({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_bp",
      data: { native_item_id: "m1", delta: "B" },
    });
    client.sendRunEvent({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_bp",
      data: { native_item_id: "m1", delta: "C" },
    });

    // Release backpressure
    fakeBuffered = 0;

    // Emit terminal event so we know replay has flushed completely
    client.sendRunEvent({
      kind: "run.completed",
      thread_id: "th_1",
      run_id: "run_bp",
      data: {},
    });

    await server.waitForFrames((frames) =>
      frames.some((f) => f.type === "runner.event" && f.payload.kind === "run.completed"),
    );

    const combined = server.received
      .filter((f) => f.type === "runner.event")
      .filter((f) => f.payload.kind === "text.delta")
      .map((f) => String(f.payload.data.delta))
      .join("");
    expect(combined).toBe("ABC");
  });

  it("reports already-acked non-terminal runs with last_acked_seq in runner.hello across quiet pod failover", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: ["run_quiet", "run_fresh"], loadedThreadIds: ["th_1"] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
    });
    cleanups.push(() => client.stop());

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const hello1 = server.received[0]!;
    server.sendToLatest({
      id: "ack_h1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello1.id, acked_runs: [] },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === hello1.id));

    // Send seq 1 and 2 and have the old pod ACK both so buffer.entries becomes empty.
    client.sendRunEvent({ kind: "run.started", thread_id: "th_1", run_id: "run_quiet", data: {} });
    client.sendRunEvent({ kind: "text.delta", thread_id: "th_1", run_id: "run_quiet", data: { delta: "hi" } });
    await server.waitForFrames((frames) => frames.filter((f) => f.type === "runner.event").length === 2);

    server.sendToLatest({
      id: "ack_2",
      type: "server.ack",
      ts: Date.now(),
      payload: { run_id: "run_quiet", ack_seq: 2 },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.run_id === "run_quiet" && a.ack_seq === 2));

    // Kill pod connection during a quiet pause (e.g. tool sleep) with zero buffered entries.
    server.connections[0]!.terminate();

    await server.waitForFrames(
      (frames) => frames.filter((f) => f.type === "runner.hello").length === 2,
    );
    const hello2 = server.received.filter((f) => f.type === "runner.hello")[1]!;
    expect(hello2.type).toBe("runner.hello");
    if (hello2.type === "runner.hello") {
      expect(hello2.payload.active_runs_authoritative).toBe(true);
      expect(hello2.payload.active_runs).toEqual([
        { run_id: "run_quiet", last_seq: 2, last_acked_seq: 2 },
        { run_id: "run_fresh", last_seq: 0 },
      ]);
    }
  });

  it("reconnects and replays unacked frames when server returns a transient event processing failed ACK", async () => {
    const server = await startMockWsServer();
    cleanups.push(() => server.close());

    const ackWaiter = makeAckWaiter();
    const client = new RunnerWsClient({
      url: server.url,
      runnerToken: "tok",
      environmentId: "env_1",
      runnerVersion: "0.1.0",
      workspaceRoot: "/workspace",
      podName: "pod-0",
      heartbeatMs: 60_000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      getProviders: async () => [sampleProvider()],
      getHeartbeatState: () => ({ activeRunIds: ["run_retry"], loadedThreadIds: ["th_1"] }),
      onServerFrame: async () => {},
      onAck: ackWaiter.onAck,
    });
    cleanups.push(() => client.stop());

    client.start();
    await server.waitForFrames((frames) => frames.some((f) => f.type === "runner.hello"));
    const hello1 = server.received[0]!;
    server.sendToLatest({
      id: "ack_h1",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello1.id, acked_runs: [] },
    });
    await ackWaiter.waitForAck((acks) => acks.some((a) => a.ref_id === hello1.id));

    client.sendRunEvent({ kind: "text.delta", thread_id: "th_1", run_id: "run_retry", data: { delta: "A" } });
    await server.waitForFrames((frames) =>
      frames.some((f) => f.type === "runner.event" && f.payload.run_id === "run_retry"),
    );
    const evFrame = server.received.find((f) => f.type === "runner.event" && f.payload.run_id === "run_retry")!;

    // Simulate transient server-side OnEvent failure (e.g. GetPost baseline read failed)
    server.sendToLatest({
      id: "ack_err",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: evFrame.id, run_id: "run_retry", error: "event processing failed" },
    });

    // Runner must reconnect, re-hello, and replay seq 1 cleanly!
    await server.waitForFrames((frames) => frames.filter((f) => f.type === "runner.hello").length === 2);
    const hello2 = server.received.filter((f) => f.type === "runner.hello")[1]!;
    const beforeReplay = server.received.length;
    server.sendToLatest({
      id: "ack_h2",
      type: "server.ack",
      ts: Date.now(),
      payload: { ref_id: hello2.id, acked_runs: [{ run_id: "run_retry", last_acked_seq: 0 }] },
    });
    await server.waitForFrames(
      (frames) => frames.slice(beforeReplay).some((f) => f.type === "runner.event" && f.seq === 1),
    );
  });
});
