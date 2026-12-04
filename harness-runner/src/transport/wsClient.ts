import WebSocket from "ws";

import { decodeServerFrame, encodeFrame, makeFrame } from "../protocol/codec.js";
import {
  TERMINAL_RUN_EVENT_KINDS,
  type ActiveRunRef,
  type AgentProviderInstance,
  type RunnerEventPayload,
  type ServerAckPayload,
  type ServerFrame,
  type WireEnvelope,
} from "../protocol/types.js";

export interface HeartbeatState {
  readonly activeRunIds: ReadonlyArray<string>;
  readonly loadedThreadIds: ReadonlyArray<string>;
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
  readonly maxBufferedFramesPerRun?: number;
  readonly getProviders: () => Promise<ReadonlyArray<AgentProviderInstance>>;
  readonly getHeartbeatState: () => HeartbeatState;
  readonly onServerFrame: (frame: ServerFrame) => Promise<void> | void;
  readonly log?: (level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) => void;
}

interface RunRingBuffer {
  nextSeq: number;
  lastAckedSeq: number;
  terminal: boolean;
  frames: Array<WireEnvelope<"runner.event", RunnerEventPayload>>;
}

export class RunnerWsClient {
  private readonly options: RunnerWsClientOptions;
  private readonly heartbeatMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxBufferedFramesPerRun: number;
  private readonly startedAtMs = Date.now();
  private readonly runBuffers = new Map<string, RunRingBuffer>();

  private ws: WebSocket | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectAttempt = 0;
  private helloAcked = false;
  private pendingHelloId: string | undefined;
  private stopped = false;

  constructor(options: RunnerWsClientOptions) {
    this.options = options;
    this.heartbeatMs = Math.max(20, options.heartbeatMs ?? 25_000);
    this.reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? 500);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 30_000);
    this.maxBufferedFramesPerRun = Math.max(16, options.maxBufferedFramesPerRun ?? 2_000);
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.helloAcked = false;
    this.pendingHelloId = undefined;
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

  sendRunEvent(payload: RunnerEventPayload): number {
    const runId = payload.run_id;
    if (!runId) {
      throw new Error("sendRunEvent requires payload.run_id");
    }

    let buffer = this.runBuffers.get(runId);
    if (!buffer) {
      buffer = {
        nextSeq: 1,
        lastAckedSeq: 0,
        terminal: false,
        frames: [],
      };
      this.runBuffers.set(runId, buffer);
    }

    const seq = buffer.nextSeq++;
    if (TERMINAL_RUN_EVENT_KINDS.has(payload.kind)) {
      buffer.terminal = true;
    }

    const frame = makeFrame("runner.event", payload, { seq });
    buffer.frames.push(frame);
    if (buffer.frames.length > this.maxBufferedFramesPerRun) {
      buffer.frames.shift();
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.helloAcked) {
      this.sendRaw(this.ws, frame);
    }

    return seq;
  }

  sendRunlessEvent(payload: RunnerEventPayload): void {
    const frame = makeFrame("runner.event", payload);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendRaw(this.ws, frame);
    }
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }

    this.clearTimers();
    this.helloAcked = false;
    this.pendingHelloId = undefined;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.runnerToken}`,
    };
    if (this.options.environmentId) {
      headers["X-Bettermost-Environment-Id"] = this.options.environmentId;
    }

    const socket = new WebSocket(this.options.url, { headers });
    this.ws = socket;

    socket.on("open", () => {
      if (this.ws !== socket || this.stopped) {
        socket.close();
        return;
      }
      this.reconnectAttempt = 0;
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
      this.clearHeartbeatTimer();
      this.options.log?.("info", "Runner WebSocket closed", {
        code,
        reason: reason.toString("utf8"),
      });
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
  }

  private async onOpen(socket: WebSocket): Promise<void> {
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

    const activeRuns: ActiveRunRef[] = [];
    for (const [runId, buffer] of this.runBuffers) {
      if (buffer.frames.length > 0) {
        activeRuns.push({
          run_id: runId,
          last_seq: buffer.nextSeq - 1,
        });
      }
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
    });
    this.pendingHelloId = helloFrame.id;
    this.sendRaw(socket, helloFrame);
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
    if (payload.error) {
      this.options.log?.("warn", "Server returned protocol error in server.ack", {
        refId: payload.ref_id,
        error: payload.error,
      });
    }

    // Hello ACK & replay alignment
    if (
      payload.acked_runs !== undefined ||
      (this.pendingHelloId !== undefined && payload.ref_id === this.pendingHelloId)
    ) {
      const ackedByRun = new Map<string, number>();
      for (const entry of payload.acked_runs ?? []) {
        ackedByRun.set(entry.run_id, entry.last_acked_seq);
      }

      const toReplay: Array<WireEnvelope<"runner.event", RunnerEventPayload>> = [];
      for (const [runId, buffer] of [...this.runBuffers.entries()]) {
        const serverAcked = ackedByRun.get(runId);
        if (serverAcked !== undefined) {
          buffer.lastAckedSeq = Math.max(buffer.lastAckedSeq, serverAcked);
        }
        buffer.frames = buffer.frames.filter((f) => (f.seq ?? 0) > buffer.lastAckedSeq);
        if (buffer.terminal && buffer.frames.length === 0) {
          this.runBuffers.delete(runId);
          continue;
        }
        for (const frame of buffer.frames) {
          toReplay.push(frame);
        }
      }

      this.pendingHelloId = undefined;
      this.helloAcked = true;

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        for (const frame of toReplay) {
          this.sendRaw(this.ws, frame);
        }
      }
    }

    // Per-run incremental ACK
    if (payload.run_id && payload.ack_seq !== undefined) {
      const buffer = this.runBuffers.get(payload.run_id);
      if (buffer) {
        buffer.lastAckedSeq = Math.max(buffer.lastAckedSeq, payload.ack_seq);
        buffer.frames = buffer.frames.filter((f) => (f.seq ?? 0) > buffer.lastAckedSeq);
        if (buffer.terminal && buffer.frames.length === 0) {
          this.runBuffers.delete(payload.run_id);
        }
      }
    }
  }

  private startHeartbeat(socket: WebSocket): void {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN || this.stopped) {
        return;
      }
      const state = this.options.getHeartbeatState();
      const hb = makeFrame("runner.heartbeat", {
        environment_id: this.options.environmentId,
        active_run_ids: [...state.activeRunIds],
        loaded_thread_ids: [...state.loadedThreadIds],
        uptime_seconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
      });
      this.sendRaw(socket, hb);
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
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
    this.reconnectTimer.unref?.();
  }

  private sendRaw(socket: WebSocket, frame: WireEnvelope<string, unknown>): void {
    try {
      socket.send(encodeFrame(frame));
    } catch (err) {
      this.options.log?.("warn", "Failed to send WebSocket frame", {
        type: frame.type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeatTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
