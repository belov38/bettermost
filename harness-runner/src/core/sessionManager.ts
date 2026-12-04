import { DeltaCoalescer } from "./deltaCoalescer.js";
import {
  toWireProviderInstance,
  type HarnessDriver,
  type ProviderSnapshot,
} from "./driver.js";
import { resolveWorkspaceCwd, WorkspacePathError } from "./workspace.js";
import {
  TERMINAL_RUN_EVENT_KINDS,
  type AgentDriverKind,
  type AgentProviderInstance,
  type RunnerEventKind,
  type RunnerEventPayload,
  type ServerFrame,
} from "../protocol/types.js";
import type { HeartbeatState } from "../transport/wsClient.js";

export interface RunnerEventSink {
  sendRunEvent(payload: RunnerEventPayload): void;
  sendRunlessEvent(payload: RunnerEventPayload): void;
}

export interface SessionManagerOptions {
  readonly environmentId: string;
  readonly workspaceRoot: string;
  readonly deltaFlushMs: number;
  readonly drivers: ReadonlyArray<HarnessDriver>;
  readonly sink: RunnerEventSink;
  readonly log?: (
    level: "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

interface ActiveRunEntry {
  readonly runId: string;
  readonly threadId: string;
  readonly driverKind: AgentDriverKind;
}

interface LoadedThreadEntry {
  readonly threadId: string;
  readonly driverKind: AgentDriverKind;
  nativeThreadId?: string;
}

const BARRIER_EVENT_KINDS: ReadonlySet<RunnerEventKind> = new Set([
  "reasoning.done",
  "item.upsert",
  "request.opened",
  "request.expired",
  "run.completed",
  "run.interrupted",
  "run.failed",
]);

export class SessionManager {
  private readonly environmentId: string;
  private readonly workspaceRoot: string;
  private readonly drivers = new Map<AgentDriverKind, HarnessDriver>();
  private readonly cachedSnapshots = new Map<AgentDriverKind, ProviderSnapshot>();
  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly loadedThreads = new Map<string, LoadedThreadEntry>();
  private readonly sink: RunnerEventSink;
  private readonly coalescer: DeltaCoalescer;
  private readonly log?: SessionManagerOptions["log"];

  constructor(options: SessionManagerOptions) {
    this.environmentId = options.environmentId;
    this.workspaceRoot = options.workspaceRoot;
    this.sink = options.sink;
    this.log = options.log;

    this.coalescer = new DeltaCoalescer({
      flushIntervalMs: options.deltaFlushMs,
      onFlush: (entry) => {
        this.sink.sendRunEvent({
          kind: entry.kind,
          thread_id: entry.threadId,
          run_id: entry.runId,
          ...(entry.nativeThreadId ? { native_thread_id: entry.nativeThreadId } : {}),
          ...(entry.nativeTurnId ? { native_turn_id: entry.nativeTurnId } : {}),
          data: {
            delta: entry.delta,
            ...(entry.nativeItemId ? { native_item_id: entry.nativeItemId } : {}),
          },
        });
      },
    });

    for (const driver of options.drivers) {
      this.registerDriver(driver);
    }
  }

  registerDriver(driver: HarnessDriver): void {
    this.drivers.set(driver.driverKind, driver);
    driver.setEventListener((event) => this.handleDriverEvent(event));
  }

  getHeartbeatState(): HeartbeatState {
    return {
      activeRunIds: [...this.activeRuns.keys()],
      loadedThreadIds: [...this.loadedThreads.keys()],
    };
  }

  async probeProviders(
    requestedDrivers?: ReadonlyArray<AgentDriverKind>,
  ): Promise<ReadonlyArray<AgentProviderInstance>> {
    const targets: HarnessDriver[] =
      requestedDrivers && requestedDrivers.length > 0
        ? requestedDrivers
            .map((kind) => this.drivers.get(kind))
            .filter((d): d is HarnessDriver => d !== undefined)
        : [...this.drivers.values()];

    await Promise.all(
      targets.map(async (driver) => {
        try {
          const snapshot = await driver.probe();
          this.cachedSnapshots.set(driver.driverKind, snapshot);
        } catch (err) {
          this.log?.("warn", "Driver probe failed", {
            driverKind: driver.driverKind,
            error: err instanceof Error ? err.message : String(err),
          });
          this.cachedSnapshots.set(driver.driverKind, {
            driverKind: driver.driverKind,
            instanceKey: "default",
            displayName: driver.driverKind,
            enabled: true,
            status: "error",
            authStatus: "error",
            capabilities: driver.capabilities,
            models: [],
            updatedAt: Date.now(),
          });
        }
      }),
    );

    // Ensure every registered driver has an entry in the complete inventory
    const inventory: AgentProviderInstance[] = [];
    for (const driver of this.drivers.values()) {
      let snapshot = this.cachedSnapshots.get(driver.driverKind);
      if (!snapshot) {
        snapshot = await driver.probe();
        this.cachedSnapshots.set(driver.driverKind, snapshot);
      }
      inventory.push(toWireProviderInstance(snapshot, this.environmentId || undefined));
    }
    return inventory;
  }

  async handleServerFrame(frame: ServerFrame): Promise<void> {
    switch (frame.type) {
      case "server.ack":
        return;

      case "server.start_turn": {
        const p = frame.payload;
        const driver = this.drivers.get(p.driver_kind);
        if (!driver) {
          this.sink.sendRunEvent({
            kind: "run.failed",
            thread_id: p.thread_id,
            run_id: p.run_id,
            data: {
              error_code: "unsupported_driver",
              error_message: `No harness driver registered for "${p.driver_kind}"`,
            },
          });
          return;
        }

        let resolvedCwd: string;
        try {
          resolvedCwd = await resolveWorkspaceCwd({
            workspaceRoot: this.workspaceRoot,
            threadId: p.thread_id,
            requestedCwd: p.cwd,
          });
        } catch (err) {
          this.sink.sendRunEvent({
            kind: "run.failed",
            thread_id: p.thread_id,
            run_id: p.run_id,
            data: {
              error_code:
                err instanceof WorkspacePathError ? "invalid_workspace_cwd" : "workspace_error",
              error_message: err instanceof Error ? err.message : String(err),
            },
          });
          return;
        }

        this.activeRuns.set(p.run_id, {
          runId: p.run_id,
          threadId: p.thread_id,
          driverKind: p.driver_kind,
        });
        this.loadedThreads.set(p.thread_id, {
          threadId: p.thread_id,
          driverKind: p.driver_kind,
          ...(p.native_thread_id ? { nativeThreadId: p.native_thread_id } : {}),
        });

        try {
          await driver.ensureSession();
          const started = await driver.startTurn({
            runId: p.run_id,
            threadId: p.thread_id,
            ...(p.native_thread_id ? { nativeThreadId: p.native_thread_id } : {}),
            ...(p.model ? { model: p.model } : {}),
            runtimeMode: p.runtime_mode,
            interactionMode: p.interaction_mode,
            cwd: resolvedCwd,
            prompt: p.prompt,
            ...(p.attachments ? { attachments: p.attachments } : {}),
            ...(p.handoff ? { handoff: p.handoff } : {}),
          });
          if (started.nativeThreadId) {
            const loaded = this.loadedThreads.get(p.thread_id);
            if (loaded) {
              loaded.nativeThreadId = started.nativeThreadId;
            }
          }
        } catch (err) {
          this.coalescer.flushRun(p.run_id);
          this.activeRuns.delete(p.run_id);
          this.sink.sendRunEvent({
            kind: "run.failed",
            thread_id: p.thread_id,
            run_id: p.run_id,
            data: {
              error_code: "turn_start_failed",
              error_message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      case "server.steer_turn": {
        const p = frame.payload;
        const active = this.activeRuns.get(p.run_id);
        const driver = active ? this.drivers.get(active.driverKind) : undefined;
        if (!driver) {
          this.log?.("warn", "Cannot steer unknown or inactive run", { runId: p.run_id });
          return;
        }
        await driver.steerTurn({
          runId: p.run_id,
          threadId: p.thread_id,
          message: p.message,
        });
        return;
      }

      case "server.interrupt_turn": {
        const p = frame.payload;
        const active = this.activeRuns.get(p.run_id);
        const driver = active ? this.drivers.get(active.driverKind) : undefined;
        if (!driver) {
          this.log?.("warn", "Cannot interrupt unknown or inactive run", { runId: p.run_id });
          return;
        }
        await driver.interruptTurn({
          runId: p.run_id,
          threadId: p.thread_id,
          ...(p.reason ? { reason: p.reason } : {}),
        });
        return;
      }

      case "server.respond_request": {
        const p = frame.payload;
        const active = this.activeRuns.get(p.run_id);
        const driver = active ? this.drivers.get(active.driverKind) : undefined;
        if (!driver) {
          this.log?.("warn", "Cannot respond to request for unknown run", {
            runId: p.run_id,
            requestId: p.request_id,
          });
          return;
        }
        await driver.respondRequest({
          requestId: p.request_id,
          runId: p.run_id,
          threadId: p.thread_id,
          nativeRequestId: p.native_request_id,
          status: p.status,
          response: p.response,
        });
        return;
      }

      case "server.unload_thread": {
        const p = frame.payload;
        const driver = this.drivers.get(p.driver_kind);
        const loaded = this.loadedThreads.get(p.thread_id);
        const nativeThreadId = p.native_thread_id ?? loaded?.nativeThreadId;
        this.loadedThreads.delete(p.thread_id);
        if (driver) {
          await driver.unloadThread({
            threadId: p.thread_id,
            ...(nativeThreadId ? { nativeThreadId } : {}),
          });
        }
        return;
      }

      case "server.generate_title": {
        const p = frame.payload;
        const driver = this.drivers.get(p.driver_kind);
        if (!driver) {
          return;
        }
        const title = await driver.generateTitle({
          threadId: p.thread_id,
          ...(p.model ? { model: p.model } : {}),
          promptExcerpt: p.prompt_excerpt,
          responseExcerpt: p.response_excerpt,
        });
        this.sink.sendRunlessEvent({
          kind: "title.generated",
          thread_id: p.thread_id,
          data: { title },
        });
        return;
      }

      case "server.probe_providers": {
        const providers = await this.probeProviders(frame.payload.drivers);
        this.sink.sendRunlessEvent({
          kind: "providers.probed",
          thread_id: "",
          data: { providers },
        });
        return;
      }
    }
  }

  async shutdown(): Promise<void> {
    this.coalescer.flushAll();
    this.coalescer.close();
    await Promise.all(
      [...this.drivers.values()].map(async (driver) => {
        try {
          await driver.shutdown();
        } catch (err) {
          this.log?.("warn", "Driver shutdown error", {
            driverKind: driver.driverKind,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
    this.activeRuns.clear();
    this.loadedThreads.clear();
  }

  private handleDriverEvent(event: RunnerEventPayload): void {
    const runId = event.run_id;

    if ((event.kind === "text.delta" || event.kind === "reasoning.delta") && runId) {
      const delta = typeof event.data.delta === "string" ? event.data.delta : "";
      const nativeItemId =
        typeof event.data.native_item_id === "string" ? event.data.native_item_id : undefined;
      this.coalescer.append({
        runId,
        threadId: event.thread_id,
        kind: event.kind,
        ...(event.native_thread_id ? { nativeThreadId: event.native_thread_id } : {}),
        ...(event.native_turn_id ? { nativeTurnId: event.native_turn_id } : {}),
        ...(nativeItemId ? { nativeItemId } : {}),
        delta,
      });
      return;
    }

    if (runId && BARRIER_EVENT_KINDS.has(event.kind)) {
      this.coalescer.flushRun(runId);
    }

    if (runId && TERMINAL_RUN_EVENT_KINDS.has(event.kind)) {
      this.activeRuns.delete(runId);
    }

    if (event.native_thread_id && event.thread_id) {
      const loaded = this.loadedThreads.get(event.thread_id);
      if (loaded) {
        loaded.nativeThreadId = event.native_thread_id;
      }
    }

    if (runId) {
      this.sink.sendRunEvent(event);
    } else {
      this.sink.sendRunlessEvent(event);
    }
  }
}
