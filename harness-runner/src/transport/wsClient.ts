import WebSocket from "ws";

import { decodeServerFrame, encodeFrame, makeFrame } from "../protocol/codec.js";
import {
  TERMINAL_RUN_EVENT_KINDS,
  type ActiveRunRef,
  type AgentProviderInstance,
  type RunnerEventKind,
  type RunnerEventPayload,
  type RunnerProviderAuthProgressPayload,
  type ServerAckPayload,
  type ServerFrame,
  type WireEnvelope,
} from "../protocol/types.js";

export interface HeartbeatState {
  readonly activeRunIds: ReadonlyArray<string>;
  readonly loadedThreadIds: ReadonlyArray<string>;
}

export interface BackpressureInfo {
  readonly runId: string;
  readonly kind: RunnerEventKind;
  readonly overflow: boolean;
  readonly bufferedBytes: number;
  readonly maxBufferedBytes: number;
}

export interface RunnerWsClientOptions {
  readonly url: string;
  readonly runnerToken: string;
  readonly environmentId: string;
  readonly runnerVersion: string;
  readonly workspaceRoot: string;
  readonly podName: string;
  readonly nodeName?: string;
  readonly heartbeatMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly helloAckTimeoutMs?: number;
  readonly maxBufferedBytes?: number;
  readonly terminalReserveBytes?: number;
  readonly terminalAckTtlMs?: number;
  readonly maxWsBufferedAmountBytes?: number;
  readonly getProviders: () => Promise<ReadonlyArray<AgentProviderInstance>>;
  readonly getHeartbeatState: () => HeartbeatState;
  readonly onServerFrame: (frame: ServerFrame) => Promise<void> | void;
  readonly onDisconnect?: () => void;
  readonly onAck?: (payload: ServerAckPayload) => void;
  readonly onBackpressure?: (info: BackpressureInfo) => void;
  readonly log?: (
    level: "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

interface BufferedFrameEntry {
  frame: WireEnvelope<"runner.event", RunnerEventPayload>;
  encoded: string;
  bytes: number;
  sent: boolean;
}

interface RunRingBuffer {
  nextSeq: number;
  lastAckedSeq: number;
  terminal: boolean;
  terminalAtMs?: number;
  entries: BufferedFrameEntry[];
}

interface UnconfirmedFrame {
  readonly encoded: string;
  failures: number;
  retryScheduled?: boolean;
}

// Losing one of these loses a user's message. The server ignores a repeat.
const CONFIRMED_RUNLESS_EVENT_KINDS: ReadonlySet<RunnerEventKind> = new Set(["steer.undelivered"]);
const MAX_UNCONFIRMED_FRAME_FAILURES = 5;

const DEFAULT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const DEFAULT_TERMINAL_RESERVE_BYTES = 64 * 1024;
const DEFAULT_TERMINAL_ACK_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_WS_BUFFERED_AMOUNT_BYTES = 1024 * 1024;
const DEFAULT_HELLO_ACK_TIMEOUT_MS = 15_000;

const DELTA_EVENT_KINDS: ReadonlySet<RunnerEventKind> = new Set([
  "text.delta",
  "reasoning.delta",
]);

function isCriticalEventKind(kind: RunnerEventKind): boolean {
  return !DELTA_EVENT_KINDS.has(kind);
}

function isUnsentCoalescableDelta(
  entry: BufferedFrameEntry,
): entry is BufferedFrameEntry & {
  frame: WireEnvelope<
    "runner.event",
    RunnerEventPayload & { kind: "text.delta" | "reasoning.delta" }
  >;
} {
  const kind = entry.frame.payload.kind;
  return (
    !entry.sent &&
    (kind === "text.delta" || kind === "reasoning.delta") &&
    typeof entry.frame.payload.data.delta === "string"
  );
}

export class RunnerWsClient {
  private readonly options: RunnerWsClientOptions;
  private readonly heartbeatMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly helloAckTimeoutMs: number;
  private readonly maxBufferedBytes: number;
  private readonly terminalReserveBytes: number;
  private readonly terminalAckTtlMs: number;
  private readonly maxWsBufferedAmountBytes: number;
  private readonly startedAtMs = Date.now();
  private readonly runBuffers = new Map<string, RunRingBuffer>();

  /** Runless frames kept until the server confirms them, by frame ID. */
  private readonly unconfirmedFrames = new Map<string, UnconfirmedFrame>();

  private totalBufferedBytes = 0;
  private ws: WebSocket | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private helloAckTimer: NodeJS.Timeout | undefined;
  private reconnectAttempt = 0;
  private helloAcked = false;
  private pendingHelloId: string | undefined;
  private replaying = false;
  private sentSeqByRunOnCurrentConn = new Map<string, number>();
  private stopped = false;

  constructor(options: RunnerWsClientOptions) {
    if (!options.environmentId || options.environmentId.trim().length === 0) {
      throw new Error("RunnerWsClient requires a non-empty environmentId");
    }
    this.options = options;
    this.heartbeatMs = Math.max(20, options.heartbeatMs ?? 25_000);
    this.reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? 500);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 30_000);
    this.helloAckTimeoutMs = Math.max(20, options.helloAckTimeoutMs ?? DEFAULT_HELLO_ACK_TIMEOUT_MS);
    this.maxBufferedBytes = Math.max(512, options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES);
    this.terminalReserveBytes = Math.min(
      Math.floor(this.maxBufferedBytes / 2),
      Math.max(128, options.terminalReserveBytes ?? DEFAULT_TERMINAL_RESERVE_BYTES),
    );
    this.terminalAckTtlMs = Math.max(20, options.terminalAckTtlMs ?? DEFAULT_TERMINAL_ACK_TTL_MS);
    this.maxWsBufferedAmountBytes = Math.max(
      64,
      options.maxWsBufferedAmountBytes ?? DEFAULT_MAX_WS_BUFFERED_AMOUNT_BYTES,
    );
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.helloAcked = false;
    this.pendingHelloId = undefined;
    this.replaying = false;
    this.clearTimers();

    const socket = this.ws;
    this.ws = undefined;
    if (!socket) {
      return;
    }

    if (socket.readyState === WebSocket.CLOSED) {
      return;
    }

    await new Promise<void>((resolve) => {
      const done = () => resolve();
      socket.once("close", done);
      try {
        socket.close(1000, "runner shutting down");
      } catch {
        socket.terminate();
        resolve();
      }
      setTimeout(() => {
        try {
          socket.terminate();
        } catch {
          // ignore
        }
        resolve();
      }, 1_000).unref?.();
    });
  }

  isConnected(): boolean {
    return this.ws !== undefined && this.ws.readyState === WebSocket.OPEN && this.helloAcked;
  }

  getBufferedBytes(): number {
    return this.totalBufferedBytes;
  }

  sendRunEvent(payload: RunnerEventPayload): number {
    const runId = payload.run_id;
    if (!runId) {
      throw new Error("sendRunEvent requires payload.run_id");
    }

    this.purgeExpiredTerminalRuns();

    let buffer = this.runBuffers.get(runId);
    if (!buffer) {
      buffer = {
        nextSeq: 1,
        lastAckedSeq: 0,
        terminal: false,
        entries: [],
      };
      this.runBuffers.set(runId, buffer);
    }

    const isTerminal = TERMINAL_RUN_EVENT_KINDS.has(payload.kind);
    const isCritical = isCriticalEventKind(payload.kind);
    const seq = buffer.nextSeq++;
    if (isTerminal) {
      buffer.terminal = true;
      buffer.terminalAtMs = Date.now();
    }

    const frame = makeFrame("runner.event", payload, { seq });
    const encoded = encodeFrame(frame);
    const entry: BufferedFrameEntry = {
      frame,
      encoded,
      bytes: Buffer.byteLength(encoded, "utf8"),
      sent: false,
    };

    const budgetLimit = isCritical
      ? this.maxBufferedBytes
      : Math.max(0, this.maxBufferedBytes - this.terminalReserveBytes);

    if (this.totalBufferedBytes + entry.bytes > budgetLimit) {
      // 1. Coalesce ONLY unsent (sent === false) deltas — never mutate already-sent frames!
      this.coalesceAllUnsentDeltas();
    }

    if (this.totalBufferedBytes + entry.bytes > budgetLimit) {
      if (isCritical) {
        // 2. Critical frames (request.opened, run.started, item.upsert, terminal) first shed deltas
        this.shedDeltaFrames(entry.bytes, this.maxBufferedBytes);

        // 3. For terminal frames, shed this run's own non-terminal frames before evicting other runs
        if (isTerminal && this.totalBufferedBytes + entry.bytes > this.maxBufferedBytes) {
          this.shedOwnNonTerminalFrames(runId, entry.bytes, this.maxBufferedBytes);
        }

        // 4. Only critical frames may evict oldest unacknowledged terminal runs FIFO;
        //    non-critical deltas must NEVER evict another run's undelivered terminal event.
        if (this.totalBufferedBytes + entry.bytes > this.maxBufferedBytes) {
          this.evictOldestTerminalRuns(entry.bytes, this.maxBufferedBytes, runId);
        }

        // 5. If a terminal frame still doesn't fit offline, shed oldest other non-terminal frames
        //    so the server is never left waiting indefinitely on a completed/failed run.
        if (isTerminal && this.totalBufferedBytes + entry.bytes > this.maxBufferedBytes) {
          this.shedOtherNonTerminalFrames(runId, entry.bytes, this.maxBufferedBytes);
        }

        if (this.totalBufferedBytes + entry.bytes > this.maxBufferedBytes) {
          this.options.log?.(
            "error",
            "Replay buffer exhausted even after eviction; cannot buffer critical frame",
            {
              runId,
              kind: payload.kind,
              bufferedBytes: this.totalBufferedBytes,
              maxBufferedBytes: this.maxBufferedBytes,
            },
          );
          this.options.onBackpressure?.({
            runId,
            kind: payload.kind,
            overflow: true,
            bufferedBytes: this.totalBufferedBytes,
            maxBufferedBytes: this.maxBufferedBytes,
          });
          // Best-effort live send if connected, without exceeding global byte cap
          if (
            this.ws &&
            this.ws.readyState === WebSocket.OPEN &&
            this.helloAcked &&
            !this.replaying &&
            this.ws.bufferedAmount < this.maxWsBufferedAmountBytes
          ) {
            this.sendEncoded(this.ws, entry.encoded, "runner.event");
            this.sentSeqByRunOnCurrentConn.set(runId, seq);
          }
          return seq;
        }
      } else {
        // Non-critical delta: try merging into an UNSENT tail delta first
        if (this.tryMergeIntoUnsentRunTail(buffer, entry, budgetLimit)) {
          this.maybeSendOrReplay(runId);
          return seq;
        }
        this.options.log?.("warn", "Replay buffer byte budget reached; applying backpressure", {
          runId,
          kind: payload.kind,
          bufferedBytes: this.totalBufferedBytes,
          maxBufferedBytes: this.maxBufferedBytes,
        });
        this.options.onBackpressure?.({
          runId,
          kind: payload.kind,
          overflow: false,
          bufferedBytes: this.totalBufferedBytes,
          maxBufferedBytes: this.maxBufferedBytes,
        });
        if (
          this.ws &&
          this.ws.readyState === WebSocket.OPEN &&
          this.helloAcked &&
          !this.replaying &&
          this.ws.bufferedAmount < this.maxWsBufferedAmountBytes
        ) {
          this.sendEncoded(this.ws, entry.encoded, "runner.event");
          this.sentSeqByRunOnCurrentConn.set(runId, seq);
        }
        return seq;
      }
    }

    buffer.entries.push(entry);
    this.totalBufferedBytes += entry.bytes;

    // Opportunistically coalesce unsent deltas when offline & nearing budget
    if (
      !this.helloAcked &&
      this.totalBufferedBytes > Math.floor((this.maxBufferedBytes - this.terminalReserveBytes) * 0.75)
    ) {
      this.coalesceRunUnsentDeltas(buffer);
    }

    this.maybeSendOrReplay(runId);
    return seq;
  }

  sendRunlessEvent(payload: RunnerEventPayload): void {
    const frame = makeFrame("runner.event", payload);
    if (CONFIRMED_RUNLESS_EVENT_KINDS.has(payload.kind)) {
      this.unconfirmedFrames.set(frame.id, { encoded: encodeFrame(frame), failures: 0 });
      this.sendUnconfirmedFrame(frame.id);
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendRaw(this.ws, frame);
    }
  }

  private sendUnconfirmedFrame(id: string): void {
    const entry = this.unconfirmedFrames.get(id);
    if (entry && !entry.retryScheduled && this.helloAcked && this.ws?.readyState === WebSocket.OPEN) {
      this.sendEncoded(this.ws, entry.encoded, "runner.event");
    }
  }

  private settleUnconfirmedFrame(id: string, error: string | undefined): void {
    const entry = this.unconfirmedFrames.get(id);
    if (!entry) {
      return;
    }
    // Any other error is a refusal that a retry cannot change.
    if (error === "event processing failed" && entry.retryScheduled) {
      return; // Another copy of the same report failed too.
    }
    if (error === "event processing failed" && ++entry.failures < MAX_UNCONFIRMED_FRAME_FAILURES) {
      entry.retryScheduled = true;
      setTimeout(() => {
        entry.retryScheduled = false;
        this.sendUnconfirmedFrame(id);
      }, this.reconnectMaxMs).unref();
      return;
    }
    this.unconfirmedFrames.delete(id);
  }

  /**
   * Sends an ephemeral provider auth progress frame without buffering or replay.
   * Auth challenges and tokens must never enter replay buffers or logs.
   */
  sendProviderAuthProgress(payload: RunnerProviderAuthProgressPayload): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.helloAcked) {
      return;
    }
    const frame = makeFrame("runner.provider_auth.progress", payload);
    this.sendRaw(this.ws, frame);
  }

  private maybeSendOrReplay(runId: string): void {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.helloAcked) {
      return;
    }
    if (this.replaying) {
      return;
    }
    const buffer = this.runBuffers.get(runId);
    if (!buffer || buffer.entries.length === 0) {
      return;
    }
    if (socket.bufferedAmount >= this.maxWsBufferedAmountBytes) {
      void this.flushPendingFrames(socket);
      return;
    }
    const lastSent = this.sentSeqByRunOnCurrentConn.get(runId) ?? buffer.lastAckedSeq;
    for (const entry of buffer.entries) {
      const seq = entry.frame.seq ?? 0;
      if (seq <= lastSent) continue;
      if (socket.bufferedAmount >= this.maxWsBufferedAmountBytes) {
        void this.flushPendingFrames(socket);
        return;
      }
      this.sendEncoded(socket, entry.encoded, "runner.event");
      entry.sent = true;
      this.sentSeqByRunOnCurrentConn.set(runId, seq);
    }
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }

    this.clearTimers();
    this.helloAcked = false;
    this.pendingHelloId = undefined;
    this.replaying = false;
    this.sentSeqByRunOnCurrentConn.clear();
    this.markAllEntriesUnsent();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.runnerToken}`,
      "X-Bettermost-Environment-Id": this.options.environmentId,
    };

    const socket = new WebSocket(this.options.url, { headers });
    this.ws = socket;

    socket.on("open", () => {
      if (this.ws !== socket || this.stopped) {
        socket.close();
        return;
      }
      void this.onOpen(socket);
    });

    socket.on("message", (data) => {
      if (this.ws !== socket || this.stopped) {
        return;
      }
      const text = typeof data === "string" ? data : data.toString("utf8");
      this.handleIncoming(text);
    });

    socket.on("error", (err) => {
      this.options.log?.("warn", "Runner WebSocket error", { error: err.message });
    });

    socket.on("close", (code, reason) => {
      if (this.ws !== socket) {
        return;
      }
      this.ws = undefined;
      this.helloAcked = false;
      this.pendingHelloId = undefined;
      this.replaying = false;
      this.markAllEntriesUnsent();
      this.clearHeartbeatTimer();
      this.clearHelloAckTimer();
      this.options.log?.("info", "Runner WebSocket closed", {
        code,
        reason: reason.toString("utf8"),
      });
      this.options.onDisconnect?.();
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
  }

  private markAllEntriesUnsent(): void {
    for (const buffer of this.runBuffers.values()) {
      for (const entry of buffer.entries) {
        entry.sent = false;
      }
    }
  }

  private async onOpen(socket: WebSocket): Promise<void> {
    this.purgeExpiredTerminalRuns();

    let providers: ReadonlyArray<AgentProviderInstance> = [];
    try {
      providers = await this.options.getProviders();
    } catch (err) {
      this.options.log?.("error", "Failed to probe providers for runner.hello", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (this.ws !== socket || socket.readyState !== WebSocket.OPEN || this.stopped) {
      return;
    }

    const activeRunIds = new Set<string>(this.options.getHeartbeatState().activeRunIds);
    for (const [runId, buffer] of this.runBuffers) {
      if (buffer.entries.length > 0 || !buffer.terminal) {
        activeRunIds.add(runId);
      }
    }
    const activeRuns: ActiveRunRef[] = [];
    for (const runId of activeRunIds) {
      const buffer = this.runBuffers.get(runId);
      activeRuns.push({
        run_id: runId,
        last_seq: buffer ? buffer.nextSeq - 1 : 0,
        ...(buffer && buffer.lastAckedSeq > 0 ? { last_acked_seq: buffer.lastAckedSeq } : {}),
      });
    }

    const helloFrame = makeFrame("runner.hello", {
      environment_id: this.options.environmentId,
      runner_version: this.options.runnerVersion,
      protocol_version: 1 as const,
      workspace_root: this.options.workspaceRoot,
      pod_name: this.options.podName,
      ...(this.options.nodeName ? { node_name: this.options.nodeName } : {}),
      providers,
      active_runs: activeRuns,
      active_runs_authoritative: true,
    });
    this.pendingHelloId = helloFrame.id;
    this.sendRaw(socket, helloFrame);
    this.startHelloAckTimeout(socket);
    this.startHeartbeat(socket);
  }

  private handleIncoming(raw: string): void {
    let frame: ServerFrame;
    try {
      frame = decodeServerFrame(raw);
    } catch (err) {
      this.options.log?.("warn", "Failed to decode server frame", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (frame.type === "server.ack") {
      this.handleAck(frame.payload);
      return;
    }

    Promise.resolve(this.options.onServerFrame(frame)).catch((err) => {
      this.options.log?.("error", "Unhandled error processing server frame", {
        type: frame.type,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private handleAck(payload: ServerAckPayload): void {
    const isHelloAck =
      this.pendingHelloId !== undefined &&
      (payload.ref_id === this.pendingHelloId || payload.acked_runs !== undefined);

    if (payload.ref_id !== undefined) {
      this.settleUnconfirmedFrame(payload.ref_id, payload.error);
    }

    if (payload.error) {
      this.options.log?.("warn", "Server returned protocol error in server.ack", {
        refId: payload.ref_id,
        error: payload.error,
      });
      if (isHelloAck || !this.helloAcked) {
        this.clearHelloAckTimer();
        this.pendingHelloId = undefined;
        this.helloAcked = false;
        this.options.onAck?.(payload);
        try {
          this.ws?.close(1008, "hello ack rejected");
        } catch {
          this.ws?.terminate();
        }
        return;
      }
      if (payload.run_id && payload.error === "event processing failed") {
        // Transient server-side event processing error: close socket so reconnect
        // aligns with server's last_acked_seq and replays unacknowledged frames
        // with exponential backoff instead of stalling on out_of_order_seq.
        this.options.onAck?.(payload);
        try {
          this.ws?.close(1011, "transient event processing error");
        } catch {
          this.ws?.terminate();
        }
        return;
      }
    }

    if (isHelloAck) {
      this.clearHelloAckTimer();
      const ackedByRun = new Map<string, number>();
      for (const entry of payload.acked_runs ?? []) {
        ackedByRun.set(entry.run_id, entry.last_acked_seq);
      }

      let hasPendingReplay = false;
      for (const [runId, buffer] of [...this.runBuffers.entries()]) {
        const serverAcked = ackedByRun.get(runId);
        if (serverAcked !== undefined) {
          this.pruneRunEntries(runId, buffer, serverAcked);
        }
        this.sentSeqByRunOnCurrentConn.set(runId, buffer.lastAckedSeq);
        if (buffer.entries.some((e) => (e.frame.seq ?? 0) > buffer.lastAckedSeq)) {
          hasPendingReplay = true;
        }
      }

      // Defer resetting reconnectAttempt whenever replay frames are pending so repeated
      // replay failures (whether via error ACK or direct server close) preserve backoff.
      if (!hasPendingReplay) {
        this.reconnectAttempt = 0;
      }

      this.pendingHelloId = undefined;
      this.helloAcked = true;
      this.options.onAck?.(payload);

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        void this.flushPendingFrames(this.ws);
      }
      for (const id of this.unconfirmedFrames.keys()) {
        this.sendUnconfirmedFrame(id);
      }
      return;
    }

    if (payload.run_id && payload.ack_seq !== undefined) {
      this.reconnectAttempt = 0;
      const buffer = this.runBuffers.get(payload.run_id);
      if (buffer) {
        this.pruneRunEntries(payload.run_id, buffer, payload.ack_seq);
      }
    }

    this.options.onAck?.(payload);
  }

  private async flushPendingFrames(socket: WebSocket): Promise<void> {
    if (this.replaying) {
      return;
    }
    this.replaying = true;
    try {
      while (
        !this.stopped &&
        this.ws === socket &&
        socket.readyState === WebSocket.OPEN &&
        this.helloAcked
      ) {
        let sentAny = false;
        for (const [runId, buffer] of [...this.runBuffers.entries()]) {
          while (
            !this.stopped &&
            this.ws === socket &&
            socket.readyState === WebSocket.OPEN &&
            this.helloAcked
          ) {
            const lastSent = this.sentSeqByRunOnCurrentConn.get(runId) ?? buffer.lastAckedSeq;
            // Check whether there is anything left to send BEFORE awaiting drain.
            if (!buffer.entries.some((e) => (e.frame.seq ?? 0) > lastSent)) {
              break;
            }
            if (socket.bufferedAmount >= this.maxWsBufferedAmountBytes) {
              await this.waitForDrain(socket);
              if (
                this.stopped ||
                this.ws !== socket ||
                socket.readyState !== WebSocket.OPEN ||
                !this.helloAcked
              ) {
                return;
              }
            }
            // Pick the next unsent entry synchronously right before sendEncoded so
            // coalescing during waitForDrain() can never cause duplicate delivery.
            const freshLastSent = this.sentSeqByRunOnCurrentConn.get(runId) ?? buffer.lastAckedSeq;
            const entry = buffer.entries.find((e) => (e.frame.seq ?? 0) > freshLastSent);
            if (!entry) {
              break;
            }
            this.sendEncoded(socket, entry.encoded, "runner.event");
            entry.sent = true;
            this.sentSeqByRunOnCurrentConn.set(runId, entry.frame.seq ?? freshLastSent);
            sentAny = true;
          }
        }
        if (!sentAny) {
          break;
        }
      }
    } finally {
      this.replaying = false;
    }
  }

  private waitForDrain(socket: WebSocket): Promise<void> {
    return new Promise<void>((resolve) => {
      const check = () => {
        if (
          this.stopped ||
          this.ws !== socket ||
          socket.readyState !== WebSocket.OPEN ||
          socket.bufferedAmount < this.maxWsBufferedAmountBytes
        ) {
          resolve();
          return;
        }
        setTimeout(check, 5);
      };
      setTimeout(check, 5);
    });
  }

  private pruneRunEntries(runId: string, buffer: RunRingBuffer, ackSeq: number): void {
    buffer.lastAckedSeq = Math.max(buffer.lastAckedSeq, ackSeq);
    const kept: BufferedFrameEntry[] = [];
    for (const entry of buffer.entries) {
      if ((entry.frame.seq ?? 0) <= buffer.lastAckedSeq) {
        this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - entry.bytes);
      } else {
        kept.push(entry);
      }
    }
    buffer.entries = kept;
    if (buffer.terminal && buffer.entries.length === 0) {
      this.runBuffers.delete(runId);
      this.sentSeqByRunOnCurrentConn.delete(runId);
    }
  }

  private purgeExpiredTerminalRuns(): void {
    const now = Date.now();
    for (const [runId, buffer] of [...this.runBuffers.entries()]) {
      if (
        buffer.terminal &&
        buffer.terminalAtMs !== undefined &&
        now - buffer.terminalAtMs >= this.terminalAckTtlMs
      ) {
        for (const entry of buffer.entries) {
          this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - entry.bytes);
        }
        this.runBuffers.delete(runId);
        this.sentSeqByRunOnCurrentConn.delete(runId);
        this.options.log?.("warn", "Expired unacknowledged terminal run from replay buffer", {
          runId,
          unackedFrames: buffer.entries.length,
        });
      }
    }
  }

  private evictOldestTerminalRuns(
    neededBytes: number,
    budgetLimit: number,
    excludeRunId: string,
  ): void {
    if (this.totalBufferedBytes + neededBytes <= budgetLimit) {
      return;
    }
    const terminalRuns = [...this.runBuffers.entries()]
      .filter(([runId, buf]) => runId !== excludeRunId && buf.terminal)
      .sort((a, b) => (a[1].terminalAtMs ?? 0) - (b[1].terminalAtMs ?? 0));

    for (const [runId, buffer] of terminalRuns) {
      if (this.totalBufferedBytes + neededBytes <= budgetLimit) {
        break;
      }
      for (const entry of buffer.entries) {
        this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - entry.bytes);
      }
      this.runBuffers.delete(runId);
      this.sentSeqByRunOnCurrentConn.delete(runId);
      this.options.log?.(
        "warn",
        "Evicted oldest unacknowledged terminal run from replay buffer to enforce maxBufferedBytes",
        {
          runId,
          evictedFrames: buffer.entries.length,
        },
      );
    }
  }

  private shedDeltaFrames(neededBytes: number, budgetLimit: number): void {
    for (const buffer of this.runBuffers.values()) {
      while (this.totalBufferedBytes + neededBytes > budgetLimit && buffer.entries.length > 0) {
        const idx = buffer.entries.findIndex((e) => DELTA_EVENT_KINDS.has(e.frame.payload.kind));
        if (idx === -1) break;
        const [removed] = buffer.entries.splice(idx, 1);
        if (removed) {
          this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - removed.bytes);
        }
      }
      if (this.totalBufferedBytes + neededBytes <= budgetLimit) {
        return;
      }
    }
  }

  private shedOwnNonTerminalFrames(
    targetRunId: string,
    neededBytes: number,
    budgetLimit: number,
  ): void {
    const own = this.runBuffers.get(targetRunId);
    if (!own) return;
    while (this.totalBufferedBytes + neededBytes > budgetLimit && own.entries.length > 0) {
      const idx = own.entries.findIndex(
        (e) => !TERMINAL_RUN_EVENT_KINDS.has(e.frame.payload.kind),
      );
      if (idx === -1) break;
      const [removed] = own.entries.splice(idx, 1);
      if (removed) {
        this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - removed.bytes);
      }
    }
  }

  private shedOtherNonTerminalFrames(
    targetRunId: string,
    neededBytes: number,
    budgetLimit: number,
  ): void {
    for (const [runId, buffer] of this.runBuffers.entries()) {
      if (runId === targetRunId) continue;
      while (this.totalBufferedBytes + neededBytes > budgetLimit && buffer.entries.length > 0) {
        const idx = buffer.entries.findIndex(
          (e) => !TERMINAL_RUN_EVENT_KINDS.has(e.frame.payload.kind),
        );
        if (idx === -1) break;
        const [removed] = buffer.entries.splice(idx, 1);
        if (removed) {
          this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - removed.bytes);
        }
      }
      if (this.totalBufferedBytes + neededBytes <= budgetLimit) {
        return;
      }
    }
  }

  private coalesceAllUnsentDeltas(): void {
    for (const buffer of this.runBuffers.values()) {
      this.coalesceRunUnsentDeltas(buffer);
    }
  }

  private coalesceRunUnsentDeltas(buffer: RunRingBuffer): void {
    if (buffer.entries.length < 2) {
      return;
    }
    const merged: BufferedFrameEntry[] = [];
    let deltaBytesChange = 0;

    for (const entry of buffer.entries) {
      const prev = merged.at(-1);
      if (
        prev &&
        isUnsentCoalescableDelta(prev) &&
        isUnsentCoalescableDelta(entry) &&
        prev.frame.payload.kind === entry.frame.payload.kind &&
        prev.frame.payload.data.native_item_id === entry.frame.payload.data.native_item_id
      ) {
        const combinedDelta =
          String(prev.frame.payload.data.delta) + String(entry.frame.payload.data.delta);
        const combinedFrame: WireEnvelope<"runner.event", RunnerEventPayload> = {
          ...entry.frame,
          payload: {
            ...entry.frame.payload,
            data: {
              ...entry.frame.payload.data,
              delta: combinedDelta,
            },
          },
        };
        const encoded = encodeFrame(combinedFrame);
        const newBytes = Buffer.byteLength(encoded, "utf8");
        deltaBytesChange += newBytes - (prev.bytes + entry.bytes);
        merged[merged.length - 1] = {
          frame: combinedFrame,
          encoded,
          bytes: newBytes,
          sent: false,
        };
      } else {
        merged.push(entry);
      }
    }

    buffer.entries = merged;
    this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes + deltaBytesChange);
  }

  private tryMergeIntoUnsentRunTail(
    buffer: RunRingBuffer,
    incoming: BufferedFrameEntry,
    budgetLimit: number,
  ): boolean {
    const prev = buffer.entries.at(-1);
    if (
      !prev ||
      !isUnsentCoalescableDelta(prev) ||
      !isUnsentCoalescableDelta(incoming) ||
      prev.frame.payload.kind !== incoming.frame.payload.kind ||
      prev.frame.payload.data.native_item_id !== incoming.frame.payload.data.native_item_id
    ) {
      return false;
    }
    const combinedDelta =
      String(prev.frame.payload.data.delta) + String(incoming.frame.payload.data.delta);
    const combinedFrame: WireEnvelope<"runner.event", RunnerEventPayload> = {
      ...incoming.frame,
      payload: {
        ...incoming.frame.payload,
        data: {
          ...incoming.frame.payload.data,
          delta: combinedDelta,
        },
      },
    };
    const encoded = encodeFrame(combinedFrame);
    const newBytes = Buffer.byteLength(encoded, "utf8");
    if (this.totalBufferedBytes - prev.bytes + newBytes > budgetLimit) {
      return false;
    }
    this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - prev.bytes + newBytes);
    buffer.entries[buffer.entries.length - 1] = {
      frame: combinedFrame,
      encoded,
      bytes: newBytes,
      sent: false,
    };
    return true;
  }

  private startHelloAckTimeout(socket: WebSocket): void {
    this.clearHelloAckTimer();
    this.helloAckTimer = setTimeout(() => {
      this.helloAckTimer = undefined;
      if (this.ws !== socket || this.helloAcked || this.stopped) {
        return;
      }
      this.options.log?.("warn", "Timed out waiting for server.ack on runner.hello; reconnecting", {
        timeoutMs: this.helloAckTimeoutMs,
      });
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    }, this.helloAckTimeoutMs);
  }

  private startHeartbeat(socket: WebSocket): void {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN || this.stopped) {
        return;
      }
      this.purgeExpiredTerminalRuns();
      const state = this.options.getHeartbeatState();
      const hb = makeFrame("runner.heartbeat", {
        environment_id: this.options.environmentId,
        active_run_ids: [...state.activeRunIds],
        loaded_thread_ids: [...state.loadedThreadIds],
        uptime_seconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
      });
      this.sendRaw(socket, hb);
      // The server's reply can be lost while the connection stays up.
      for (const id of this.unconfirmedFrames.keys()) {
        this.sendUnconfirmedFrame(id);
      }
    }, this.heartbeatMs);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) {
      return;
    }
    const exp = Math.min(this.reconnectAttempt, 10);
    const baseDelay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** exp);
    const jitterFactor = 0.75 + Math.random() * 0.5;
    const delayMs = Math.max(10, Math.round(baseDelay * jitterFactor));
    this.reconnectAttempt++;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delayMs);
  }

  private sendRaw(socket: WebSocket, frame: WireEnvelope<string, unknown>): void {
    this.sendEncoded(socket, encodeFrame(frame), frame.type);
  }

  private sendEncoded(socket: WebSocket, encoded: string, frameType: string): void {
    try {
      socket.send(encoded);
    } catch (err) {
      this.options.log?.("warn", "Failed to send WebSocket frame", {
        type: frameType,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private clearHelloAckTimer(): void {
    if (this.helloAckTimer) {
      clearTimeout(this.helloAckTimer);
      this.helloAckTimer = undefined;
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearHelloAckTimer();
    this.clearHeartbeatTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
