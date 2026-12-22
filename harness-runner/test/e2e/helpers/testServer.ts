import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";

import type {
  RunnerEventPayload,
  RunnerHelloPayload,
  ServerFrame,
  ServerStartTurnPayload,
} from "../../../src/protocol/types.js";

export interface RecordedEvent {
  readonly seq?: number;
  /** 1-based index of the connection the frame arrived on. */
  readonly connection: number;
  readonly payload: RunnerEventPayload;
}

type EventPredicate = (e: RunnerEventPayload, seq?: number) => boolean;

export interface TestServer {
  readonly url: string;
  readonly hellos: RunnerHelloPayload[];
  readonly events: RecordedEvent[];
  readonly connections: number;
  /** When true (default), every sequenced runner.event is acked as soon as it arrives. */
  autoAck: boolean;
  waitForHello(n?: number, timeoutMs?: number): Promise<RunnerHelloPayload>;
  waitFor(pred: EventPredicate, timeoutMs?: number): Promise<RunnerEventPayload>;
  runEvents(runId: string): RecordedEvent[];
  send(type: ServerFrame["type"], payload: unknown): void;
  startTurn(
    p: Partial<ServerStartTurnPayload> &
      Pick<ServerStartTurnPayload, "run_id" | "thread_id" | "driver_kind" | "prompt">,
  ): void;
  ack(runId: string, seq: number): void;
  /** Acks the highest seq received so far for a run. */
  ackAll(runId: string): void;
  dropConnection(): void;
  setDiagnostics(fn: () => string): void;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
// Startup probes every provider before the first hello; allow slow CI hosts.
const HELLO_TIMEOUT_MS = 20_000;

/** A minimal stand-in for the Bettermost runner WebSocket endpoint. */
export async function startTestServer(opts: { autoAck?: boolean } = {}): Promise<TestServer> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected WS address");

  const hellos: RunnerHelloPayload[] = [];
  const events: RecordedEvent[] = [];
  const ackedSeq = new Map<string, number>();
  const maxSeq = new Map<string, number>();
  const waiters = new Set<() => void>();
  let socket: WebSocket | undefined;
  let connections = 0;
  let diagnostics: () => string = () => "";

  const notify = () => {
    for (const w of [...waiters]) w();
  };

  const sendFrame = (type: string, payload: unknown) => {
    socket?.send(JSON.stringify({ id: randomUUID(), type, ts: Date.now(), payload }));
  };

  const ack = (runId: string, seq: number) => {
    if (seq > (ackedSeq.get(runId) ?? 0)) ackedSeq.set(runId, seq);
    sendFrame("server.ack", { run_id: runId, ack_seq: seq });
  };

  const server: TestServer = {
    url: `ws://127.0.0.1:${addr.port}/api/v4/harness/runner/ws`,
    hellos,
    events,
    get connections() {
      return connections;
    },
    autoAck: opts.autoAck ?? true,
    waitForHello: (n = 1, timeoutMs = HELLO_TIMEOUT_MS) =>
      waitUntil(() => hellos[n - 1], `runner.hello #${n}`, timeoutMs),
    waitFor: (pred, timeoutMs = DEFAULT_TIMEOUT_MS) =>
      waitUntil(
        () => events.find((e) => pred(e.payload, e.seq))?.payload,
        "matching runner.event",
        timeoutMs,
      ),
    runEvents: (runId) => events.filter((e) => e.payload.run_id === runId),
    send: sendFrame,
    startTurn: (p) =>
      sendFrame("server.start_turn", {
        runtime_mode: "auto",
        interaction_mode: "default",
        ...p,
      }),
    ack,
    ackAll: (runId) => {
      const seq = maxSeq.get(runId);
      if (seq !== undefined) ack(runId, seq);
    },
    dropConnection: () => socket?.terminate(),
    setDiagnostics: (fn) => {
      diagnostics = fn;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };

  function waitUntil<T>(probe: () => T | undefined, what: string, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const check = () => {
        const hit = probe();
        if (hit === undefined) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(hit);
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        const recent = events
          .slice(-20)
          .map((e) => `  #${e.connection} seq=${e.seq ?? "-"} ${e.payload.kind} run=${e.payload.run_id ?? "-"} ${JSON.stringify(e.payload.data).slice(0, 200)}`)
          .join("\n");
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${what}\nLast events:\n${recent}\nRunner stderr tail:\n${diagnostics().slice(-2048)}`,
          ),
        );
      }, timeoutMs);
      waiters.add(check);
      check();
    });
  }

  wss.on("connection", (ws) => {
    socket = ws;
    connections += 1;
    const connection = connections;
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString("utf8")) as {
        id: string;
        type: string;
        seq?: number;
        payload: unknown;
      };
      if (frame.type === "runner.hello") {
        const hello = frame.payload as RunnerHelloPayload;
        hellos.push(hello);
        const ackedRuns = (hello.active_runs ?? []).map((r) => ({
          run_id: r.run_id,
          last_acked_seq: ackedSeq.get(r.run_id) ?? 0,
        }));
        sendFrame("server.ack", { ref_id: frame.id, acked_runs: ackedRuns });
      } else if (frame.type === "runner.event") {
        const payload = frame.payload as RunnerEventPayload;
        events.push({ seq: frame.seq, connection, payload });
        if (frame.seq !== undefined && payload.run_id) {
          if (frame.seq > (maxSeq.get(payload.run_id) ?? 0)) maxSeq.set(payload.run_id, frame.seq);
          if (server.autoAck) ack(payload.run_id, frame.seq);
        }
      }
      notify();
    });
  });

  return server;
}
