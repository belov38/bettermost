import {
  AttachmentError,
  cleanupRunAttachments,
  formatAttachedFilesPromptBlock,
  materializeTurnAttachments,
} from "./attachments.js";
import { BackgroundCompactionCoordinator } from "./backgroundCompaction.js";
import { DeltaCoalescer } from "./deltaCoalescer.js";
import {
  toWireProviderInstance,
  type HarnessDriver,
  type ProviderSnapshot,
} from "./driver.js";
import { buildTurnMcpConfig, McpConfigError, type TurnMcpConfig } from "./mcp.js";
import { LocalMcpProxy } from "./mcpProxy.js";
import { ProviderAuthManager } from "./providerAuthManager.js";
import { redactSecrets } from "./redact.js";
import { resolveWorkspaceCwd, WorkspacePathError } from "./workspace.js";
import {
  TERMINAL_RUN_EVENT_KINDS,
  type AgentDriverKind,
  type AgentProviderInstance,
  type RunnerEventKind,
  type RunnerEventPayload,
  type RunnerProviderAuthProgressPayload,
  type ServerFrame,
  type TurnAttachment,
} from "../protocol/types.js";
import type { HeartbeatState } from "../transport/wsClient.js";

export interface RunnerEventSink {
  sendRunEvent(payload: RunnerEventPayload): void;
  sendRunlessEvent(payload: RunnerEventPayload): void;
  sendProviderAuthProgress?(payload: RunnerProviderAuthProgressPayload): void;
}

export interface SessionManagerOptions {
  readonly environmentId: string;
  readonly workspaceRoot: string;
  readonly stateDir?: string;
  readonly allowInsecureHttp?: boolean;
  readonly backgroundCompactionEnabled?: boolean;
  readonly fetchImpl?: typeof fetch;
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
  readonly abortController: AbortController;
  phase: "preparing" | "starting_driver" | "running";
  pendingInterrupt?: { readonly reason?: string };
  readonly pendingSteers: string[];
  accumulatedText: string;
  compactedFromNativeThreadId?: string;
  compactionAfterTokenCount?: number;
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

const MAX_SETTLED_RUN_HISTORY = 4_096;

export class SessionManager {
  private readonly environmentId: string;
  private readonly workspaceRoot: string;
  private readonly stateDir?: string;
  private readonly allowInsecureHttp: boolean;
  private readonly fetchImpl?: typeof fetch;
  private readonly drivers = new Map<AgentDriverKind, HarnessDriver>();
  private readonly cachedSnapshots = new Map<AgentDriverKind, ProviderSnapshot>();
  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly settledRunIds = new Set<string>();
  private readonly loadedThreads = new Map<string, LoadedThreadEntry>();
  private readonly runAttachmentDirs = new Map<string, { readonly threadId: string; readonly dir: string }>();
  private readonly threadAttachmentDirs = new Map<string, Set<string>>();
  private readonly shutdownAbort = new AbortController();
  private readonly pendingMaterializations = new Set<Promise<unknown>>();
  private readonly sink: RunnerEventSink;
  private readonly coalescer: DeltaCoalescer;
  private readonly providerAuthManager: ProviderAuthManager;
  private readonly backgroundCompaction: BackgroundCompactionCoordinator;
  private readonly mcpProxy: LocalMcpProxy;
  private readonly log?: SessionManagerOptions["log"];

  constructor(options: SessionManagerOptions) {
    this.environmentId = options.environmentId;
    this.workspaceRoot = options.workspaceRoot;
    this.stateDir = options.stateDir;
    this.allowInsecureHttp = options.allowInsecureHttp ?? false;
    this.fetchImpl = options.fetchImpl;
    this.sink = options.sink;
    this.log = options.log;

    this.backgroundCompaction = new BackgroundCompactionCoordinator({
      enabled: options.backgroundCompactionEnabled ?? false,
      getDriver: (kind) => this.drivers.get(kind),
      ...(options.log ? { log: options.log } : {}),
    });

    this.mcpProxy = new LocalMcpProxy({
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.log ? { log: options.log } : {}),
    });

    this.providerAuthManager = new ProviderAuthManager({
      getDriver: (kind) => this.drivers.get(kind),
      probeAndPublish: (drivers) => this.probeAndPublish(drivers),
      emitProgress: (payload) => {
        this.sink.sendProviderAuthProgress?.(payload);
      },
      log: this.log,
    });

    this.coalescer = new DeltaCoalescer({
      flushIntervalMs: options.deltaFlushMs,
      onFlush: (entry) => {
        if (this.settledRunIds.has(entry.runId)) {
          return;
        }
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
    driver.setBackgroundCompactionEnabled?.(this.backgroundCompaction.isEnabled());
    driver.setCompactionObserver?.({
      onTokenUsage: (evt) => {
        if (this.settledRunIds.has(evt.runId)) {
          // Still observe terminal run usage right before settle, or post-turn observation.
        }
        this.backgroundCompaction.observeUsage({
          threadId: evt.threadId,
          runId: evt.runId,
          driverKind: evt.driverKind,
          nativeThreadId: evt.nativeThreadId,
          ...(evt.model ? { model: evt.model } : {}),
          ...(evt.reasoningEffort ? { reasoningEffort: evt.reasoningEffort } : {}),
          cwd: evt.cwd,
          usage: evt.usage,
        });
      },
      onNativeCompaction: (evt) => {
        this.backgroundCompaction.invalidate({
          type: "thread.compacted",
          threadId: evt.threadId,
          ...(evt.runId ? { runId: evt.runId } : {}),
        });
      },
      onSessionReset: (evt) => {
        this.backgroundCompaction.invalidate({
          type: "driver.session_reset",
          driverKind: evt.driverKind,
        });
      },
    });
  }

  getBackgroundCompactionCoordinator(): BackgroundCompactionCoordinator {
    return this.backgroundCompaction;
  }

  setBackgroundCompactionEnabled(enabled: boolean): void {
    this.backgroundCompaction.setEnabled(enabled);
    for (const driver of this.drivers.values()) {
      driver.setBackgroundCompactionEnabled?.(enabled);
    }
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

  async probeAndPublish(
    requestedDrivers?: ReadonlyArray<AgentDriverKind>,
  ): Promise<ReadonlyArray<AgentProviderInstance>> {
    const providers = await this.probeProviders(requestedDrivers);
    this.sink.sendRunlessEvent({
      kind: "providers.probed",
      thread_id: "",
      data: { providers },
    });
    return providers;
  }

  async handleServerFrame(frame: ServerFrame): Promise<void> {
    switch (frame.type) {
      case "server.ack":
        return;

      case "server.start_turn": {
        const p = frame.payload;
        if (p.background_compaction_enabled !== undefined) {
          this.setBackgroundCompactionEnabled(p.background_compaction_enabled);
        }
        const driver = this.drivers.get(p.driver_kind);
        if (!driver) {
          this.emitTerminalOnce({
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

        const prevLoaded = this.loadedThreads.get(p.thread_id);
        if (prevLoaded && prevLoaded.driverKind !== p.driver_kind) {
          this.backgroundCompaction.invalidate({
            type: "thread.driver_changed",
            threadId: p.thread_id,
            driverKind: p.driver_kind,
          });
        }
        this.backgroundCompaction.invalidate({
          type: "run.started",
          threadId: p.thread_id,
          driverKind: p.driver_kind,
          ...(p.native_thread_id ? { nativeThreadId: p.native_thread_id } : {}),
          ...(p.model ? { model: p.model } : {}),
          ...(p.reasoning_effort ? { reasoningEffort: p.reasoning_effort } : {}),
        });

        // Register run synchronously BEFORE any await so concurrent interrupt/steer commands are captured
        const runEntry: ActiveRunEntry = {
          runId: p.run_id,
          threadId: p.thread_id,
          driverKind: p.driver_kind,
          abortController: new AbortController(),
          phase: "preparing",
          pendingSteers: [],
          accumulatedText: "",
        };
        this.activeRuns.set(p.run_id, runEntry);
        this.loadedThreads.set(p.thread_id, {
          threadId: p.thread_id,
          driverKind: p.driver_kind,
          ...(p.native_thread_id ? { nativeThreadId: p.native_thread_id } : {}),
        });

        let resolvedCwd: string;
        try {
          resolvedCwd = await resolveWorkspaceCwd({
            workspaceRoot: this.workspaceRoot,
            threadId: p.thread_id,
            requestedCwd: p.cwd,
          });
        } catch (err) {
          this.emitTerminalOnce({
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

        const earlyInterrupt = this.consumePendingInterrupt(runEntry);
        if (earlyInterrupt) {
          this.emitTerminalOnce({
            kind: "run.interrupted",
            thread_id: p.thread_id,
            run_id: p.run_id,
            data: {
              ...(earlyInterrupt.reason ? { reason: earlyInterrupt.reason } : {}),
            },
          });
          return;
        }

        let effectivePrompt = p.prompt;
        let effectiveAttachments: ReadonlyArray<TurnAttachment> | undefined = p.attachments;

        if (
          p.attachments &&
          p.attachments.length > 0 &&
          p.scoped_run_token &&
          p.api_base_url
        ) {
          const combinedSignal = AbortSignal.any([
            this.shutdownAbort.signal,
            runEntry.abortController.signal,
          ]);
          const matPromise = materializeTurnAttachments({
            runId: p.run_id,
            threadId: p.thread_id,
            attachments: p.attachments,
            scopedRunToken: p.scoped_run_token,
            apiBaseUrl: p.api_base_url,
            workspaceRoot: this.workspaceRoot,
            ...(this.stateDir ? { stateDir: this.stateDir } : {}),
            allowInsecureHttp: this.allowInsecureHttp,
            signal: combinedSignal,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          });
          this.pendingMaterializations.add(matPromise);
          try {
            const materialized = await matPromise;
            this.trackRunAttachmentDir(p.run_id, p.thread_id, materialized.runDir);
            const block = formatAttachedFilesPromptBlock(materialized.files);
            if (block) {
              effectivePrompt = `${block}\n\n${p.prompt}`;
            }
            effectiveAttachments = materialized.files.map((f) => ({
              id: f.fileId,
              name: f.name,
              mime_type: f.mimeType,
              size: f.size,
              path: f.localPath,
            }));
          } catch (err) {
            const abortedInterrupt = this.consumePendingInterrupt(runEntry);
            if (abortedInterrupt) {
              this.emitTerminalOnce({
                kind: "run.interrupted",
                thread_id: p.thread_id,
                run_id: p.run_id,
                data: {
                  ...(abortedInterrupt.reason ? { reason: abortedInterrupt.reason } : {}),
                },
              });
              return;
            }
            const rawMsg = err instanceof Error ? err.message : String(err);
            this.emitTerminalOnce({
              kind: "run.failed",
              thread_id: p.thread_id,
              run_id: p.run_id,
              data: {
                error_code:
                  err instanceof AttachmentError
                    ? "attachment_download_failed"
                    : "attachment_error",
                error_message: redactSecrets(rawMsg, p.scoped_run_token ? [p.scoped_run_token] : undefined),
              },
            });
            return;
          } finally {
            this.pendingMaterializations.delete(matPromise);
          }

          const postAttachInterrupt = this.consumePendingInterrupt(runEntry);
          if (postAttachInterrupt) {
            this.emitTerminalOnce({
              kind: "run.interrupted",
              thread_id: p.thread_id,
              run_id: p.run_id,
              data: {
                ...(postAttachInterrupt.reason ? { reason: postAttachInterrupt.reason } : {}),
              },
            });
            return;
          }
        }

        let turnMcp: TurnMcpConfig | undefined;
        try {
          turnMcp = buildTurnMcpConfig({
            ...(p.mcp_url ? { mcpUrl: p.mcp_url } : {}),
            ...(p.scoped_run_token ? { scopedRunToken: p.scoped_run_token } : {}),
            allowInsecureHttp: this.allowInsecureHttp,
          });
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          this.emitTerminalOnce({
            kind: "run.failed",
            thread_id: p.thread_id,
            run_id: p.run_id,
            data: {
              error_code:
                err instanceof McpConfigError ? "invalid_mcp_config" : "mcp_config_error",
              error_message: redactSecrets(
                rawMsg,
                p.scoped_run_token ? [p.scoped_run_token] : undefined,
              ),
            },
          });
          return;
        }

        try {
          await driver.ensureSession();

          const ensureInterrupt = this.consumePendingInterrupt(runEntry);
          if (ensureInterrupt) {
            this.emitTerminalOnce({
              kind: "run.interrupted",
              thread_id: p.thread_id,
              run_id: p.run_id,
              data: {
                ...(ensureInterrupt.reason ? { reason: ensureInterrupt.reason } : {}),
              },
            });
            return;
          }

          let effectiveNativeThreadId = p.native_thread_id;
          // Note: Control Plane attaches a compact fallback handoff (reason="session_lost") on every
          // resumed turn; only an explicit driver_switch or missing native_thread_id is a real pending handoff.
          const hasPendingHandoff =
            !effectiveNativeThreadId || p.handoff?.reason === "driver_switch";
          if (effectiveNativeThreadId) {
            const applied = await this.backgroundCompaction.tryApplyBeforeTurn({
              threadId: p.thread_id,
              runId: p.run_id,
              driverKind: p.driver_kind,
              nativeThreadId: effectiveNativeThreadId,
              ...(p.model ? { model: p.model } : {}),
              ...(p.reasoning_effort ? { reasoningEffort: p.reasoning_effort } : {}),
              cwd: resolvedCwd,
              prompt: p.prompt,
              hasPendingHandoff,
            });
            if (applied.status === "settled_command" || applied.status === "switched") {
              effectiveNativeThreadId = applied.nativeThreadId;
              runEntry.compactedFromNativeThreadId = applied.previousNativeThreadId;
              if (applied.afterTokenCount !== undefined) {
                runEntry.compactionAfterTokenCount = applied.afterTokenCount;
              }
              const loaded = this.loadedThreads.get(p.thread_id);
              if (loaded) {
                loaded.nativeThreadId = effectiveNativeThreadId;
              }
              this.sink.sendRunlessEvent({
                kind: "thread.compacted",
                thread_id: p.thread_id,
                native_thread_id: effectiveNativeThreadId,
                data: {
                  driver_kind: p.driver_kind,
                  previous_native_thread_id: applied.previousNativeThreadId,
                  ...(applied.afterTokenCount !== undefined
                    ? { after_token_count: applied.afterTokenCount }
                    : {}),
                },
              });
              if (applied.status === "settled_command") {
                this.sink.sendRunEvent({
                  kind: "run.started",
                  thread_id: p.thread_id,
                  run_id: p.run_id,
                  native_thread_id: effectiveNativeThreadId,
                  data: {
                    compacted: true,
                    compacted_from_native_thread_id: applied.previousNativeThreadId,
                  },
                });
                this.sink.sendRunEvent({
                  kind: "item.upsert",
                  thread_id: p.thread_id,
                  run_id: p.run_id,
                  native_thread_id: effectiveNativeThreadId,
                  data: {
                    native_item_id: `compaction_${p.run_id}`,
                    kind: "annotation",
                    status: "completed",
                    title: "Context compacted",
                    payload: {
                      kind: "compaction",
                      previous_native_thread_id: applied.previousNativeThreadId,
                      ...(applied.afterTokenCount !== undefined
                        ? { after_token_count: applied.afterTokenCount }
                        : {}),
                    },
                  },
                });
                this.emitTerminalOnce({
                  kind: "run.completed",
                  thread_id: p.thread_id,
                  run_id: p.run_id,
                  native_thread_id: effectiveNativeThreadId,
                  data: {
                    final_text: "Context compacted.",
                  },
                });
                return;
              }
            }
          }

          let driverMcp: TurnMcpConfig | undefined;
          if (turnMcp) {
            driverMcp = await this.mcpProxy.activateTurn(p.thread_id, p.run_id, turnMcp);
          } else {
            this.mcpProxy.clearThreadActiveTurn(p.thread_id);
          }

          runEntry.phase = "starting_driver";
          const started = await driver.startTurn({
            runId: p.run_id,
            threadId: p.thread_id,
            ...(effectiveNativeThreadId ? { nativeThreadId: effectiveNativeThreadId } : {}),
            ...(p.model ? { model: p.model } : {}),
            ...(p.reasoning_effort ? { reasoningEffort: p.reasoning_effort } : {}),
            runtimeMode: p.runtime_mode,
            interactionMode: p.interaction_mode,
            cwd: resolvedCwd,
            prompt: effectivePrompt,
            ...(effectiveAttachments ? { attachments: effectiveAttachments } : {}),
            ...(p.handoff ? { handoff: p.handoff } : {}),
            ...(driverMcp ? { mcp: driverMcp } : {}),
          });

          if (started.nativeThreadId) {
            const loaded = this.loadedThreads.get(p.thread_id);
            if (loaded) {
              loaded.nativeThreadId = started.nativeThreadId;
            }
          }

          if (this.settledRunIds.has(p.run_id)) {
            return;
          }

          runEntry.phase = "running";

          const postStartInterrupt = this.consumePendingInterrupt(runEntry);
          if (postStartInterrupt) {
            try {
              await driver.interruptTurn({
                runId: p.run_id,
                threadId: p.thread_id,
                ...(postStartInterrupt.reason ? { reason: postStartInterrupt.reason } : {}),
              });
            } catch (err) {
              this.log?.("warn", "Deferred interruptTurn failed after startTurn; keeping live run", {
                runId: p.run_id,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            return;
          }

          // Drain any queued steering messages in isolation so a rejected steer never fails the live run
          while (runEntry.pendingSteers.length > 0 && !this.settledRunIds.has(p.run_id)) {
            const message = runEntry.pendingSteers.shift()!;
            try {
              await driver.steerTurn({
                runId: p.run_id,
                threadId: p.thread_id,
                message,
              });
            } catch (err) {
              this.log?.("warn", "Queued steerTurn failed after startTurn; keeping live run", {
                runId: p.run_id,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        } catch (err) {
          // Only emit run.failed if driver did not already emit a terminal event for this run
          const rawMsg = err instanceof Error ? err.message : String(err);
          this.emitTerminalOnce({
            kind: "run.failed",
            thread_id: p.thread_id,
            run_id: p.run_id,
            data: {
              error_code: "turn_start_failed",
              error_message: redactSecrets(
                rawMsg,
                p.scoped_run_token ? [p.scoped_run_token] : undefined,
              ),
            },
          });
        }
        return;
      }

      case "server.steer_turn": {
        const p = frame.payload;
        const active = this.activeRuns.get(p.run_id);
        if (!active) {
          this.log?.("warn", "Cannot steer unknown or inactive run", { runId: p.run_id });
          return;
        }
        if (active.phase !== "running") {
          active.pendingSteers.push(p.message);
          return;
        }
        const driver = this.drivers.get(active.driverKind);
        if (!driver) {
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
        this.backgroundCompaction.invalidate({
          type: "run.interrupted",
          threadId: p.thread_id,
          runId: p.run_id,
        });
        const active = this.activeRuns.get(p.run_id);
        if (!active) {
          this.log?.("warn", "Cannot interrupt unknown or inactive run", { runId: p.run_id });
          return;
        }
        if (active.phase === "preparing") {
          active.pendingInterrupt = { ...(p.reason ? { reason: p.reason } : {}) };
          active.abortController.abort(new Error(p.reason ?? "turn interrupted"));
          return;
        }
        const driver = this.drivers.get(active.driverKind);
        if (!driver) {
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
        this.backgroundCompaction.invalidate({
          type: "thread.unloaded",
          threadId: p.thread_id,
        });
        const driver = this.drivers.get(p.driver_kind);
        const loaded = this.loadedThreads.get(p.thread_id);
        const nativeThreadId = p.native_thread_id ?? loaded?.nativeThreadId;
        this.loadedThreads.delete(p.thread_id);
        this.mcpProxy.releaseThread(p.thread_id);
        await this.cleanupThreadAttachments(p.thread_id);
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
        await this.probeAndPublish(frame.payload.drivers);
        return;
      }

      case "server.provider_auth.start": {
        await this.providerAuthManager.handleStart(frame.payload);
        return;
      }

      case "server.provider_auth.submit": {
        await this.providerAuthManager.handleSubmit(frame.payload);
        return;
      }

      case "server.provider_auth.cancel": {
        this.providerAuthManager.handleCancel(frame.payload);
        return;
      }
    }
  }

  handleDisconnect(): void {
    this.providerAuthManager.abortAllOnDisconnect();
  }

  async handleBufferOverflow(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (!active) {
      return;
    }
    const driver = this.drivers.get(active.driverKind);
    if (driver) {
      try {
        await driver.interruptTurn({
          runId: active.runId,
          threadId: active.threadId,
          reason: "buffer_overflow",
        });
      } catch (err) {
        this.log?.("warn", "Failed to interrupt run on replay buffer overflow", {
          runId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.emitTerminalOnce({
      kind: "run.failed",
      thread_id: active.threadId,
      run_id: active.runId,
      data: {
        error_code: "buffer_overflow",
        error_message: "Runner replay buffer overflowed before critical event could be delivered",
      },
    });
  }

  async shutdown(): Promise<void> {
    this.providerAuthManager.shutdown();
    this.shutdownAbort.abort(new Error("runner shutdown"));
    for (const active of this.activeRuns.values()) {
      active.abortController.abort(new Error("runner shutdown"));
    }
    if (this.pendingMaterializations.size > 0) {
      await Promise.allSettled([...this.pendingMaterializations]);
    }
    // Discard prepared compactions while drivers (e.g. OpenCode server) are still reachable.
    await this.backgroundCompaction.shutdown();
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
    await this.mcpProxy.close();
    await this.cleanupAllAttachments();
  }

  private trackRunAttachmentDir(runId: string, threadId: string, dir: string): void {
    this.runAttachmentDirs.set(runId, { threadId, dir });
    let dirs = this.threadAttachmentDirs.get(threadId);
    if (!dirs) {
      dirs = new Set<string>();
      this.threadAttachmentDirs.set(threadId, dirs);
    }
    dirs.add(dir);
  }

  private cleanupRunAttachmentsByRunId(runId: string): void {
    const entry = this.runAttachmentDirs.get(runId);
    if (!entry) {
      return;
    }
    this.runAttachmentDirs.delete(runId);
    const threadDirs = this.threadAttachmentDirs.get(entry.threadId);
    if (threadDirs) {
      threadDirs.delete(entry.dir);
      if (threadDirs.size === 0) {
        this.threadAttachmentDirs.delete(entry.threadId);
      }
    }
    void cleanupRunAttachments(entry.dir).catch((err) => {
      this.log?.("warn", "Failed to clean up run attachments directory", {
        runId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private async cleanupThreadAttachments(threadId: string): Promise<void> {
    const dirs = this.threadAttachmentDirs.get(threadId);
    if (!dirs || dirs.size === 0) {
      return;
    }
    const toRemove = [...dirs];
    this.threadAttachmentDirs.delete(threadId);
    for (const [runId, entry] of this.runAttachmentDirs.entries()) {
      if (entry.threadId === threadId) {
        this.runAttachmentDirs.delete(runId);
      }
    }
    await Promise.all(
      toRemove.map((dir) =>
        cleanupRunAttachments(dir).catch((err) => {
          this.log?.("warn", "Failed to clean up thread attachments directory", {
            threadId,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      ),
    );
  }

  private async cleanupAllAttachments(): Promise<void> {
    const dirs = new Set<string>();
    for (const entry of this.runAttachmentDirs.values()) {
      dirs.add(entry.dir);
    }
    for (const set of this.threadAttachmentDirs.values()) {
      for (const d of set) {
        dirs.add(d);
      }
    }
    this.runAttachmentDirs.clear();
    this.threadAttachmentDirs.clear();
    await Promise.all(
      [...dirs].map((dir) =>
        cleanupRunAttachments(dir).catch((err) => {
          this.log?.("warn", "Failed to clean up attachments directory on shutdown", {
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      ),
    );
  }

  private consumePendingInterrupt(
    entry: ActiveRunEntry,
  ): { readonly reason?: string } | undefined {
    const pending = entry.pendingInterrupt;
    entry.pendingInterrupt = undefined;
    return pending;
  }

  private emitTerminalOnce(event: RunnerEventPayload): void {
    const runId = event.run_id;
    if (!runId) {
      this.sink.sendRunlessEvent(event);
      return;
    }
    if (this.settledRunIds.has(runId)) {
      return;
    }
    const active = this.activeRuns.get(runId);
    const threadId = active?.threadId || event.thread_id;
    if (threadId) {
      this.mcpProxy.deactivateRun(threadId, runId);
    }
    this.coalescer.flushRun(runId);
    let outEvent = event;
    if (
      event.kind === "run.completed" &&
      active &&
      active.accumulatedText.length > 0 &&
      (typeof event.data.final_text !== "string" || event.data.final_text.length === 0)
    ) {
      outEvent = {
        ...event,
        data: {
          ...event.data,
          final_text: active.accumulatedText,
        },
      };
    }
    this.markRunSettled(runId);
    this.activeRuns.delete(runId);
    this.cleanupRunAttachmentsByRunId(runId);
    if (event.kind === "run.completed") {
      this.backgroundCompaction.recordRunCompleted({ threadId, runId });
    } else if (event.kind === "run.interrupted") {
      this.backgroundCompaction.invalidate({
        type: "run.interrupted",
        threadId,
        runId,
      });
      this.backgroundCompaction.recordRunEndedWithoutSuccess(runId);
    } else {
      this.backgroundCompaction.recordRunEndedWithoutSuccess(runId);
    }
    this.sink.sendRunEvent(outEvent);
  }

  private markRunSettled(runId: string): void {
    this.settledRunIds.add(runId);
    if (this.settledRunIds.size > MAX_SETTLED_RUN_HISTORY) {
      const oldest = this.settledRunIds.values().next().value;
      if (oldest !== undefined) {
        this.settledRunIds.delete(oldest);
      }
    }
  }

  private handleDriverEvent(event: RunnerEventPayload): void {
    const runId = event.run_id;

    if (runId && this.settledRunIds.has(runId)) {
      return;
    }

    if ((event.kind === "text.delta" || event.kind === "reasoning.delta") && runId) {
      const delta = typeof event.data.delta === "string" ? event.data.delta : "";
      if (event.kind === "text.delta" && delta.length > 0) {
        const active = this.activeRuns.get(runId);
        if (active) {
          active.accumulatedText += delta;
        }
      }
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

    if (runId && TERMINAL_RUN_EVENT_KINDS.has(event.kind)) {
      this.emitTerminalOnce(event);
      return;
    }

    if (runId && BARRIER_EVENT_KINDS.has(event.kind)) {
      this.coalescer.flushRun(runId);
    }

    if (event.native_thread_id && event.thread_id) {
      const loaded = this.loadedThreads.get(event.thread_id);
      if (loaded) {
        if (loaded.nativeThreadId && loaded.nativeThreadId !== event.native_thread_id) {
          this.backgroundCompaction.invalidate({
            type: "thread.native_session_changed",
            threadId: event.thread_id,
            nativeThreadId: event.native_thread_id,
          });
        }
        loaded.nativeThreadId = event.native_thread_id;
      }
    }

    let outgoingEvent = event;
    let compactedAnnotation: RunnerEventPayload | undefined;
    if (event.kind === "run.started" && runId) {
      const active = this.activeRuns.get(runId);
      if (active?.compactedFromNativeThreadId && event.data.session_lost !== true) {
        const previousId = active.compactedFromNativeThreadId;
        const afterTokens = active.compactionAfterTokenCount;
        active.compactedFromNativeThreadId = undefined;
        active.compactionAfterTokenCount = undefined;
        outgoingEvent = {
          ...event,
          data: {
            ...event.data,
            compacted: true,
            compacted_from_native_thread_id: previousId,
          },
        };
        compactedAnnotation = {
          kind: "item.upsert",
          thread_id: event.thread_id,
          run_id: runId,
          ...(event.native_thread_id ? { native_thread_id: event.native_thread_id } : {}),
          data: {
            native_item_id: `compaction_${runId}`,
            kind: "annotation",
            status: "completed",
            title: "Context compacted",
            payload: {
              kind: "compaction",
              previous_native_thread_id: previousId,
              ...(afterTokens !== undefined ? { after_token_count: afterTokens } : {}),
            },
          },
        };
      }
    }

    if (runId) {
      this.sink.sendRunEvent(outgoingEvent);
      if (compactedAnnotation) {
        this.sink.sendRunEvent(compactedAnnotation);
      }
    } else {
      this.sink.sendRunlessEvent(outgoingEvent);
    }
  }
}
