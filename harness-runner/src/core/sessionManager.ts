import { randomUUID } from "node:crypto";
import * as path from "node:path";

import { DEFAULT_IDLE_SESSION_TTL_MS } from "../config.js";
import {
  AttachmentError,
  cleanupRunAttachments,
  formatAttachedFilesPromptBlock,
  materializeTurnAttachments,
} from "./attachments.js";
import { BackgroundCompactionCoordinator } from "./backgroundCompaction.js";
import { DeltaCoalescer } from "./deltaCoalescer.js";
import {
  SteerNotDeliveredError,
  toWireProviderInstance,
  type HarnessDriver,
  type ProviderSnapshot,
} from "./driver.js";
import type { ProviderInstallationGate } from "./installationGate.js";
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
  type ServerRespondRequestPayload,
  type ServerSteerTurnPayload,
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
  readonly idleSessionTtlMs?: number;
  readonly warmThreadTtlMs?: number;
  readonly nowImpl?: () => number;
  readonly drivers: ReadonlyArray<HarnessDriver>;
  readonly sink: RunnerEventSink;
  readonly installationGate?: ProviderInstallationGate;
  readonly onActiveWorkChange?: (active: boolean) => void;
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
  /**
   * Aborts downloads of answer files when the run ends. Stop does not abort them itself:
   * it can fail, and then the agent still waits for the answer.
   */
  readonly answersAbort: AbortController;
  phase: "preparing" | "starting_driver" | "running";
  pendingInterrupt?: { readonly reason?: string };
  readonly pendingSteers: ServerSteerTurnPayload[];
  stopCount?: number;
  accumulatedText: string;
  readonly completedTextItems: Map<string, string>;
  compactedFromNativeThreadId?: string;
  compactionAfterTokenCount?: number;
  releaseGatePermit?: () => void;
}

interface LoadedThreadEntry {
  readonly threadId: string;
  driverKind: AgentDriverKind;
  instanceKey?: string;
  nativeThreadId?: string;
  lastActivityAt: number;
  generation: number;
  idleTimer?: ReturnType<typeof setTimeout>;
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
  private readonly idleSessionTtlMs: number;
  private readonly warmThreadTtlMs: number;
  private readonly nowImpl: () => number;
  private readonly drivers = new Map<AgentDriverKind, HarnessDriver>();
  private readonly cachedSnapshots = new Map<AgentDriverKind, ReadonlyArray<ProviderSnapshot>>();
  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly settledRunIds = new Set<string>();
  private readonly loadedThreads = new Map<string, LoadedThreadEntry>();
  private readonly pendingRequestsByThread = new Map<string, Map<string, AgentDriverKind>>();
  private readonly mruThreadByDriver = new Map<AgentDriverKind, string>();
  private readonly inFlightThreadUnloads = new Map<
    string,
    { readonly driverKind: AgentDriverKind; readonly promise: Promise<void> }
  >();
  private readonly driverIdleTimers = new Map<AgentDriverKind, ReturnType<typeof setTimeout>>();
  private readonly driverActivityGen = new Map<AgentDriverKind, number>();
  private readonly inFlightDriverReleases = new Map<AgentDriverKind, Promise<void>>();
  private readonly runAttachmentDirs = new Map<string, { readonly threadId: string; readonly dir: string }>();
  private readonly threadAttachmentDirs = new Map<string, Set<string>>();
  private readonly shutdownAbort = new AbortController();
  private readonly pendingMaterializations = new Set<Promise<unknown>>();
  private readonly sink: RunnerEventSink;
  private readonly coalescer: DeltaCoalescer;
  private readonly providerAuthManager: ProviderAuthManager;
  private readonly backgroundCompaction: BackgroundCompactionCoordinator;
  private readonly mcpProxy: LocalMcpProxy;
  private readonly installationGate?: ProviderInstallationGate;
  private readonly onActiveWorkChange?: (active: boolean) => void;
  private lastReportedWorkActive = false;
  private readonly log?: SessionManagerOptions["log"];
  private shuttingDown = false;

  constructor(options: SessionManagerOptions) {
    this.environmentId = options.environmentId;
    this.workspaceRoot = options.workspaceRoot;
    this.stateDir = options.stateDir;
    this.allowInsecureHttp = options.allowInsecureHttp ?? false;
    this.fetchImpl = options.fetchImpl;
    this.idleSessionTtlMs =
      options.idleSessionTtlMs !== undefined
        ? Math.max(0, options.idleSessionTtlMs)
        : DEFAULT_IDLE_SESSION_TTL_MS;
    this.warmThreadTtlMs =
      options.warmThreadTtlMs !== undefined ? Math.max(0, options.warmThreadTtlMs) : 0;
    this.nowImpl = options.nowImpl ?? (() => Date.now());
    this.sink = options.sink;
    this.installationGate = options.installationGate;
    this.onActiveWorkChange = options.onActiveWorkChange;
    this.log = options.log;

    this.backgroundCompaction = new BackgroundCompactionCoordinator({
      enabled: options.backgroundCompactionEnabled ?? false,
      getDriver: (kind) => this.drivers.get(kind),
      onPendingChange: (threadId, driverKind) => {
        if (this.shuttingDown) {
          return;
        }
        const entry = this.loadedThreads.get(threadId);
        if (entry && entry.driverKind === driverKind) {
          this.scheduleThreadIdleRelease(entry);
        }
        this.scheduleDriverIdleRelease(driverKind);
      },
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
          ...(evt.retainedTokens !== undefined ? { retainedTokens: evt.retainedTokens } : {}),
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

  hasActiveTurns(driverKind?: AgentDriverKind): boolean {
    if (driverKind !== undefined) {
      for (const active of this.activeRuns.values()) {
        if (active.driverKind === driverKind) {
          return true;
        }
      }
      return this.drivers.get(driverKind)?.hasActiveTurns?.() ?? false;
    }
    if (this.activeRuns.size > 0) {
      return true;
    }
    for (const driver of this.drivers.values()) {
      if (driver.hasActiveTurns?.()) {
        return true;
      }
    }
    return false;
  }

  async prepareDriverForUpdate(driverKind: AgentDriverKind): Promise<void> {
    const driver = this.drivers.get(driverKind);
    if (!driver) {
      return;
    }
    await driver.prepareForUpdate?.();
  }

  private buildInstallingSnapshots(driver: HarnessDriver): ReadonlyArray<ProviderSnapshot> {
    const cached = this.cachedSnapshots.get(driver.driverKind);
    const now = Date.now();
    if (cached && cached.length > 0) {
      return cached.map((entry) => ({
        ...entry,
        status: "installing" as const,
        updatedAt: now,
      }));
    }
    return [
      {
        driverKind: driver.driverKind,
        instanceKey: "default",
        displayName: driver.driverKind,
        enabled: true,
        status: "installing",
        authStatus: "unknown",
        capabilities: driver.capabilities,
        models: [],
        updatedAt: now,
      },
    ];
  }

  private async probeSingleDriver(
    driver: HarnessDriver,
    force: boolean,
  ): Promise<ReadonlyArray<ProviderSnapshot>> {
    this.bumpDriverActivity(driver.driverKind);
    const pendingRelease = this.inFlightDriverReleases.get(driver.driverKind);
    if (pendingRelease) {
      await pendingRelease;
    }

    let releasePermit: (() => Promise<void>) | undefined;
    if (this.installationGate) {
      releasePermit = await this.installationGate.tryAcquireExecutionPermit(driver.driverKind);
      if (!releasePermit) {
        const snapshots = this.buildInstallingSnapshots(driver);
        this.cachedSnapshots.set(driver.driverKind, snapshots);
        this.scheduleDriverIdleRelease(driver.driverKind);
        return snapshots;
      }
    }

    try {
      const snapshots = driver.probeAll
        ? await driver.probeAll({ force })
        : [await driver.probe()];
      this.cachedSnapshots.set(driver.driverKind, snapshots);
      return snapshots;
    } catch (err) {
      this.log?.("warn", "Driver probe failed", {
        driverKind: driver.driverKind,
        error: err instanceof Error ? err.message : String(err),
      });
      const fallback: ReadonlyArray<ProviderSnapshot> = [
        {
          driverKind: driver.driverKind,
          instanceKey: "default",
          displayName: driver.driverKind,
          enabled: true,
          status: "error",
          authStatus: "error",
          capabilities: driver.capabilities,
          models: [],
          updatedAt: Date.now(),
        },
      ];
      this.cachedSnapshots.set(driver.driverKind, fallback);
      return fallback;
    } finally {
      await releasePermit?.();
      this.scheduleDriverIdleRelease(driver.driverKind);
    }
  }

  async probeProviders(
    requestedDrivers?: ReadonlyArray<AgentDriverKind>,
  ): Promise<ReadonlyArray<AgentProviderInstance>> {
    const force = Boolean(requestedDrivers && requestedDrivers.length > 0);
    const targets: HarnessDriver[] =
      requestedDrivers && requestedDrivers.length > 0
        ? requestedDrivers
            .map((kind) => this.drivers.get(kind))
            .filter((d): d is HarnessDriver => d !== undefined)
        : [...this.drivers.values()];

    await Promise.all(targets.map((driver) => this.probeSingleDriver(driver, force)));

    const inventory: AgentProviderInstance[] = [];
    for (const driver of this.drivers.values()) {
      let snapshots = this.cachedSnapshots.get(driver.driverKind);
      if (!snapshots) {
        snapshots = await this.probeSingleDriver(driver, false);
      }
      for (const snapshot of snapshots) {
        inventory.push(toWireProviderInstance(snapshot, this.environmentId || undefined));
      }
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

        // Register run synchronously BEFORE any await so concurrent interrupt/steer/idle-release are captured
        const runEntry: ActiveRunEntry = {
          runId: p.run_id,
          threadId: p.thread_id,
          driverKind: p.driver_kind,
          abortController: new AbortController(),
          answersAbort: new AbortController(),
          phase: "preparing",
          pendingSteers: [],
          accumulatedText: "",
          completedTextItems: new Map(),
        };
        this.activeRuns.set(p.run_id, runEntry);
        this.notifyWorkState();
        this.bumpDriverActivity(p.driver_kind);

        const prevDriverKind = prevLoaded?.driverKind;
        if (prevLoaded?.idleTimer) {
          clearTimeout(prevLoaded.idleTimer);
          prevLoaded.idleTimer = undefined;
        }
        const now = this.nowImpl();
        const loadedEntry: LoadedThreadEntry = {
          threadId: p.thread_id,
          driverKind: p.driver_kind,
          ...(p.instance_key
            ? { instanceKey: p.instance_key }
            : prevLoaded && prevLoaded.driverKind === p.driver_kind && prevLoaded.instanceKey
              ? { instanceKey: prevLoaded.instanceKey }
              : {}),
          ...(p.native_thread_id
            ? { nativeThreadId: p.native_thread_id }
            : prevLoaded && prevLoaded.driverKind === p.driver_kind && prevLoaded.nativeThreadId
              ? { nativeThreadId: prevLoaded.nativeThreadId }
              : {}),
          lastActivityAt: now,
          generation: (prevLoaded?.generation ?? 0) + 1,
        };
        this.loadedThreads.set(p.thread_id, loadedEntry);
        if (prevDriverKind && prevDriverKind !== p.driver_kind) {
          if (this.mruThreadByDriver.get(prevDriverKind) === p.thread_id) {
            this.mruThreadByDriver.delete(prevDriverKind);
          }
          this.scheduleDriverIdleRelease(prevDriverKind);
        }
        this.markThreadMostRecent(p.thread_id, p.driver_kind);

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

        // Wait for any in-flight idle unload of this thread or idle stop of this driver
        // before touching attachments or starting the driver session.
        await this.awaitPendingReleasesForStart(p.thread_id, p.driver_kind);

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
            ...(this.log ? { log: this.log } : {}),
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
              ...(f.extractedTextPath ? { extracted_text_path: f.extractedTextPath } : {}),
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
          if (this.installationGate) {
            const gateSignal = AbortSignal.any([
              this.shutdownAbort.signal,
              runEntry.abortController.signal,
            ]);
            try {
              const releasePermit = await this.installationGate.acquireExecutionPermit(
                p.driver_kind,
                { signal: gateSignal },
              );
              if (this.settledRunIds.has(p.run_id)) {
                await releasePermit();
                return;
              }
              runEntry.releaseGatePermit = releasePermit;
            } catch (err) {
              const gateInterrupt = this.consumePendingInterrupt(runEntry);
              if (gateInterrupt) {
                this.emitTerminalOnce({
                  kind: "run.interrupted",
                  thread_id: p.thread_id,
                  run_id: p.run_id,
                  data: {
                    ...(gateInterrupt.reason ? { reason: gateInterrupt.reason } : {}),
                  },
                });
                return;
              }
              throw err;
            }
          }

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
            const compactionInterrupt = this.consumePendingInterrupt(runEntry);
            if (compactionInterrupt) {
              this.emitTerminalOnce({
                kind: "run.interrupted",
                thread_id: p.thread_id,
                run_id: p.run_id,
                data: {
                  ...(compactionInterrupt.reason ? { reason: compactionInterrupt.reason } : {}),
                },
              });
              return;
            }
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
            const mcpInterrupt = this.consumePendingInterrupt(runEntry);
            if (mcpInterrupt) {
              this.emitTerminalOnce({
                kind: "run.interrupted",
                thread_id: p.thread_id,
                run_id: p.run_id,
                data: {
                  ...(mcpInterrupt.reason ? { reason: mcpInterrupt.reason } : {}),
                },
              });
              return;
            }
          } else {
            this.mcpProxy.clearThreadActiveTurn(p.thread_id);
          }

          runEntry.phase = "starting_driver";
          const started = await driver.startTurn({
            runId: p.run_id,
            threadId: p.thread_id,
            ...(p.instance_key ? { instanceKey: p.instance_key } : {}),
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
            const steer = runEntry.pendingSteers.shift()!;
            try {
              await this.deliverSteer(runEntry, driver, steer);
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
          this.reportUndeliveredSteer(p);
          return;
        }
        this.touchThreadActivity(p.thread_id);
        if (active.phase !== "running") {
          active.pendingSteers.push(p);
          return;
        }
        const driver = this.drivers.get(active.driverKind);
        if (!driver) {
          return;
        }
        await this.deliverSteer(active, driver, p);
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
        // Stop drops the steers sent before it. One sent after it is a new request.
        active.stopCount = (active.stopCount ?? 0) + 1;
        active.pendingSteers.length = 0;
        this.touchThreadActivity(p.thread_id);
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
        if (!active || !driver) {
          this.log?.("warn", "Cannot respond to request for unknown run", {
            runId: p.run_id,
            requestId: p.request_id,
          });
          return;
        }
        this.touchThreadActivity(p.thread_id);
        const response = await this.addAnswerFiles(p, active);
        if (!response) {
          return;
        }
        await driver.respondRequest({
          requestId: p.request_id,
          runId: p.run_id,
          threadId: p.thread_id,
          nativeRequestId: p.native_request_id,
          status: p.status,
          response,
        });
        this.clearPendingRequest(p.thread_id, p.run_id, p.native_request_id);
        this.touchThreadActivity(p.thread_id);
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
        const instanceKey = p.instance_key ?? loaded?.instanceKey;
        if (loaded?.idleTimer) {
          clearTimeout(loaded.idleTimer);
          loaded.idleTimer = undefined;
        }
        if (loaded) {
          loaded.generation += 1;
        }
        this.loadedThreads.delete(p.thread_id);
        this.pendingRequestsByThread.delete(p.thread_id);
        if (this.mruThreadByDriver.get(p.driver_kind) === p.thread_id) {
          this.mruThreadByDriver.delete(p.driver_kind);
        }
        const pendingIdleUnload = this.inFlightThreadUnloads.get(p.thread_id);
        if (pendingIdleUnload) {
          await pendingIdleUnload.promise;
        }
        this.mcpProxy.releaseThread(p.thread_id);
        await this.cleanupThreadAttachments(p.thread_id);
        if (driver) {
          await driver.unloadThread({
            threadId: p.thread_id,
            ...(instanceKey ? { instanceKey } : {}),
            ...(nativeThreadId ? { nativeThreadId } : {}),
            reason: "explicit",
          });
        }
        this.scheduleDriverIdleRelease(p.driver_kind);
        return;
      }

      case "server.generate_title": {
        const p = frame.payload;
        const driver = this.drivers.get(p.driver_kind);
        if (!driver) {
          return;
        }
        this.bumpDriverActivity(p.driver_kind);
        const pendingRelease = this.inFlightDriverReleases.get(p.driver_kind);
        if (pendingRelease) {
          await pendingRelease;
        }
        const runGenerate = () =>
          driver.generateTitle({
            threadId: p.thread_id,
            ...(p.instance_key ? { instanceKey: p.instance_key } : {}),
            ...(p.model ? { model: p.model } : {}),
            promptExcerpt: p.prompt_excerpt,
            responseExcerpt: p.response_excerpt,
          });
        let title: string;
        try {
          title = this.installationGate
            ? await this.installationGate.execute(p.driver_kind, runGenerate, {
                signal: this.shutdownAbort.signal,
              })
            : await runGenerate();
        } catch (err) {
          if (this.shutdownAbort.signal.aborted) {
            return;
          }
          throw err;
        } finally {
          this.scheduleDriverIdleRelease(p.driver_kind);
        }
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
        this.bumpDriverActivity(frame.payload.driver_kind);
        try {
          await this.providerAuthManager.handleStart(frame.payload);
        } finally {
          this.scheduleDriverIdleRelease(frame.payload.driver_kind);
        }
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
    this.shuttingDown = true;
    this.clearAllIdleTimers();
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
    if (this.inFlightThreadUnloads.size > 0 || this.inFlightDriverReleases.size > 0) {
      await Promise.allSettled([
        ...[...this.inFlightThreadUnloads.values()].map((u) => u.promise),
        ...this.inFlightDriverReleases.values(),
      ]);
    }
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
    const permitReleases: Array<Promise<void>> = [];
    for (const active of this.activeRuns.values()) {
      const release = active.releaseGatePermit;
      active.releaseGatePermit = undefined;
      if (release) {
        permitReleases.push(Promise.resolve(release()));
      }
    }
    this.activeRuns.clear();
    this.notifyWorkState();
    this.loadedThreads.clear();
    if (permitReleases.length > 0) {
      await Promise.allSettled(permitReleases);
    }
    this.pendingRequestsByThread.clear();
    this.mruThreadByDriver.clear();
    this.driverActivityGen.clear();
    await this.mcpProxy.close();
    await this.cleanupAllAttachments();
  }

  /**
   * Downloads files attached to answers and names their local paths in the custom answer text,
   * the only part of an answer every agent accepts as free text. A failed download still
   * answers the question: the agent is waiting, and the server already took the reply.
   * Returns undefined when the run ended or the runner is shutting down: nobody waits for the answer.
   */
  private async addAnswerFiles(
    p: ServerRespondRequestPayload,
    active: ActiveRunEntry,
  ): Promise<Record<string, unknown> | undefined> {
    const answers = p.response.answers;
    if (!p.attachments?.length || typeof answers !== "object" || answers === null) {
      return p.response;
    }
    const lines = new Map<string, string>();
    try {
      const download = materializeTurnAttachments({
        runId: p.run_id,
        subdirectory: `${p.request_id}-${randomUUID()}`,
        threadId: p.thread_id,
        attachments: p.attachments,
        scopedRunToken: p.scoped_run_token ?? "",
        apiBaseUrl: p.api_base_url ?? "",
        workspaceRoot: this.workspaceRoot,
        ...(this.stateDir ? { stateDir: this.stateDir } : {}),
        allowInsecureHttp: this.allowInsecureHttp,
        signal: AbortSignal.any([this.shutdownAbort.signal, active.answersAbort.signal]),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        ...(this.log ? { log: this.log } : {}),
      });
      this.pendingMaterializations.add(download);
      try {
        const { runDir, files } = await download;
        this.trackRunAttachmentDir(p.run_id, p.thread_id, path.dirname(runDir));
        if (!this.activeRuns.has(p.run_id)) {
          this.cleanupRunAttachmentsByRunId(p.run_id);
        }
        for (const file of files) {
          lines.set(file.fileId, formatAttachedFilesPromptBlock([file]));
        }
      } finally {
        this.pendingMaterializations.delete(download);
      }
    } catch (err) {
      this.log?.("warn", "Failed to download files attached to an answer", {
        runId: p.run_id,
        error: err instanceof Error ? redactSecrets(err.message) : String(err),
      });
      for (const file of p.attachments) {
        lines.set(file.id ?? "", `[Attached file "${file.name}" could not be downloaded]`);
      }
    }
    if (active.answersAbort.signal.aborted || this.shutdownAbort.signal.aborted) {
      return undefined;
    }
    const next: Record<string, unknown> = {};
    for (const [questionId, answer] of Object.entries(answers)) {
      const { file_ids: fileIds, ...rest } = (answer ?? {}) as Record<string, unknown>;
      if (!Array.isArray(fileIds)) {
        next[questionId] = answer;
        continue;
      }
      const text = typeof rest.custom === "string" ? [rest.custom] : [];
      const files = fileIds.flatMap((id) => lines.get(String(id)) ?? []);
      next[questionId] = { ...rest, custom: [...text, ...files].filter(Boolean).join("\n\n") };
    }
    return { ...p.response, answers: next };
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
      (typeof event.data.final_text !== "string" || event.data.final_text.length === 0)
    ) {
      const fallbackText =
        active.accumulatedText.length > 0
          ? active.accumulatedText
          : [...active.completedTextItems.values()].filter((text) => text.length > 0).join("\n\n");
      if (fallbackText.length > 0) {
        outEvent = {
          ...event,
          data: {
            ...event.data,
            final_text: fallbackText,
          },
        };
      }
    }
    this.markRunSettled(runId);
    active?.answersAbort.abort(new Error("run ended"));
    const releasePermit = active?.releaseGatePermit;
    if (active) {
      active.releaseGatePermit = undefined;
    }
    this.activeRuns.delete(runId);
    releasePermit?.();
    this.notifyWorkState();
    if (threadId) {
      this.clearPendingRequestsForRun(threadId, runId);
    }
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
    for (const steer of active?.pendingSteers.splice(0) ?? []) {
      this.reportUndeliveredSteer(steer);
    }

    if (threadId) {
      const loaded = this.loadedThreads.get(threadId);
      if (loaded) {
        if (event.native_thread_id) {
          loaded.nativeThreadId = event.native_thread_id;
        }
        loaded.lastActivityAt = this.nowImpl();
        loaded.generation += 1;
        this.scheduleThreadIdleRelease(loaded);
      }
    }
  }

  private async deliverSteer(
    run: ActiveRunEntry,
    driver: HarnessDriver,
    steer: ServerSteerTurnPayload,
  ): Promise<void> {
    const stopsBefore = run.stopCount;
    try {
      await driver.steerTurn({
        runId: steer.run_id,
        threadId: steer.thread_id,
        message: steer.message,
      });
    } catch (err) {
      if (!(err instanceof SteerNotDeliveredError)) {
        throw err;
      }
      const stopped = run.stopCount !== stopsBefore;
      this.log?.("warn", "Steer did not reach the agent", {
        runId: steer.run_id,
        error: err.message,
        returned: !stopped,
      });
      if (!stopped) {
        this.reportUndeliveredSteer(steer);
      }
    }
  }

  private reportUndeliveredSteer(steer: ServerSteerTurnPayload): void {
    if (!steer.steer_id) {
      return;
    }
    this.sink.sendRunlessEvent({
      kind: "steer.undelivered",
      thread_id: steer.thread_id,
      data: { steer_id: steer.steer_id },
    });
  }

  private notifyWorkState(): void {
    const active = this.activeRuns.size > 0;
    if (active === this.lastReportedWorkActive) {
      return;
    }
    this.lastReportedWorkActive = active;
    try {
      this.onActiveWorkChange?.(active);
    } catch (err) {
      this.log?.("warn", "Active work change listener failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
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

    if (event.thread_id) {
      this.touchThreadActivity(event.thread_id);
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

    if (
      event.kind === "item.upsert" &&
      runId &&
      event.data.kind === "text" &&
      event.data.status === "completed"
    ) {
      const active = this.activeRuns.get(runId);
      const payload = event.data.payload;
      const text =
        typeof payload === "object" && payload !== null && !Array.isArray(payload) && typeof (payload as Record<string, unknown>).text === "string"
          ? ((payload as Record<string, unknown>).text as string)
          : "";
      if (active && text.length > 0) {
        const key =
          typeof event.data.native_item_id === "string" && event.data.native_item_id.length > 0
            ? event.data.native_item_id
            : `text_item_${active.completedTextItems.size}`;
        active.completedTextItems.set(key, text);
      }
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

    if (event.thread_id && runId) {
      const nativeRequestId =
        typeof event.data.native_request_id === "string" ? event.data.native_request_id : undefined;
      if (event.kind === "request.opened" && nativeRequestId) {
        const active = this.activeRuns.get(runId);
        const loaded = this.loadedThreads.get(event.thread_id);
        const driverKind = active?.driverKind ?? loaded?.driverKind;
        if (driverKind) {
          this.recordPendingRequest(event.thread_id, runId, nativeRequestId, driverKind);
        }
      } else if (event.kind === "request.expired" && nativeRequestId) {
        this.clearPendingRequest(event.thread_id, runId, nativeRequestId);
        const loaded = this.loadedThreads.get(event.thread_id);
        if (loaded) {
          this.scheduleThreadIdleRelease(loaded);
        }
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

  private clearAllIdleTimers(): void {
    for (const entry of this.loadedThreads.values()) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
    }
    for (const timer of this.driverIdleTimers.values()) {
      clearTimeout(timer);
    }
    this.driverIdleTimers.clear();
  }

  private bumpDriverActivity(driverKind: AgentDriverKind): number {
    const timer = this.driverIdleTimers.get(driverKind);
    if (timer) {
      clearTimeout(timer);
      this.driverIdleTimers.delete(driverKind);
    }
    const next = (this.driverActivityGen.get(driverKind) ?? 0) + 1;
    this.driverActivityGen.set(driverKind, next);
    return next;
  }

  private touchThreadActivity(threadId: string): void {
    const loaded = this.loadedThreads.get(threadId);
    if (!loaded) {
      return;
    }
    loaded.lastActivityAt = this.nowImpl();
  }

  private pendingRequestKey(runId: string, nativeRequestId: string): string {
    return `${runId}\u0000${nativeRequestId}`;
  }

  private recordPendingRequest(
    threadId: string,
    runId: string,
    nativeRequestId: string,
    driverKind: AgentDriverKind,
  ): void {
    let threadRequests = this.pendingRequestsByThread.get(threadId);
    if (!threadRequests) {
      threadRequests = new Map<string, AgentDriverKind>();
      this.pendingRequestsByThread.set(threadId, threadRequests);
    }
    threadRequests.set(this.pendingRequestKey(runId, nativeRequestId), driverKind);
    const loaded = this.loadedThreads.get(threadId);
    if (loaded?.idleTimer) {
      clearTimeout(loaded.idleTimer);
      loaded.idleTimer = undefined;
    }
  }

  private clearPendingRequest(threadId: string, runId: string, nativeRequestId: string): void {
    const threadRequests = this.pendingRequestsByThread.get(threadId);
    if (!threadRequests) {
      return;
    }
    threadRequests.delete(this.pendingRequestKey(runId, nativeRequestId));
    if (threadRequests.size === 0) {
      this.pendingRequestsByThread.delete(threadId);
    }
  }

  private clearPendingRequestsForRun(threadId: string, runId: string): void {
    const threadRequests = this.pendingRequestsByThread.get(threadId);
    if (!threadRequests) {
      return;
    }
    const prefix = `${runId}\u0000`;
    for (const key of [...threadRequests.keys()]) {
      if (key.startsWith(prefix)) {
        threadRequests.delete(key);
      }
    }
    if (threadRequests.size === 0) {
      this.pendingRequestsByThread.delete(threadId);
    }
  }

  private hasActiveRunForThread(threadId: string): boolean {
    for (const run of this.activeRuns.values()) {
      if (run.threadId === threadId) {
        return true;
      }
    }
    return false;
  }

  private hasActiveRunForDriver(driverKind: AgentDriverKind): boolean {
    for (const run of this.activeRuns.values()) {
      if (run.driverKind === driverKind) {
        return true;
      }
    }
    return false;
  }

  private hasPendingRequestsForThread(threadId: string): boolean {
    const reqs = this.pendingRequestsByThread.get(threadId);
    return reqs !== undefined && reqs.size > 0;
  }

  private hasPendingRequestsForDriver(driverKind: AgentDriverKind): boolean {
    for (const reqs of this.pendingRequestsByThread.values()) {
      for (const kind of reqs.values()) {
        if (kind === driverKind) {
          return true;
        }
      }
    }
    return false;
  }

  private hasLoadedThreadsForDriver(driverKind: AgentDriverKind): boolean {
    for (const entry of this.loadedThreads.values()) {
      if (entry.driverKind === driverKind) {
        return true;
      }
    }
    return false;
  }

  private hasInFlightUnloadsForDriver(driverKind: AgentDriverKind): boolean {
    for (const entry of this.inFlightThreadUnloads.values()) {
      if (entry.driverKind === driverKind) {
        return true;
      }
    }
    return false;
  }

  private markThreadMostRecent(threadId: string, driverKind: AgentDriverKind): void {
    const previousMru = this.mruThreadByDriver.get(driverKind);
    this.mruThreadByDriver.set(driverKind, threadId);
    if (previousMru && previousMru !== threadId) {
      const prevEntry = this.loadedThreads.get(previousMru);
      if (
        prevEntry &&
        prevEntry.driverKind === driverKind &&
        !this.hasActiveRunForThread(previousMru) &&
        !this.hasPendingRequestsForThread(previousMru)
      ) {
        // Previous MRU thread is demoted to the standard idle TTL.
        this.scheduleThreadIdleRelease(prevEntry);
      }
    }
  }

  private effectiveDriverIdleTtlMs(driverKind: AgentDriverKind): number {
    if (this.idleSessionTtlMs <= 0) {
      return 0;
    }
    const driver = this.drivers.get(driverKind);
    const driverFloor =
      driver?.idleTimeoutMs !== undefined &&
      Number.isFinite(driver.idleTimeoutMs) &&
      driver.idleTimeoutMs > 0
        ? driver.idleTimeoutMs
        : 0;
    return Math.max(this.idleSessionTtlMs, driverFloor);
  }

  private effectiveThreadIdleTtlMs(entry: LoadedThreadEntry): number {
    const baseTtl = this.effectiveDriverIdleTtlMs(entry.driverKind);
    if (baseTtl <= 0) {
      return 0;
    }
    const driver = this.drivers.get(entry.driverKind);
    if (!driver || !driver.capabilities.supportsResume) {
      return 0;
    }
    if (
      this.warmThreadTtlMs > baseTtl &&
      this.mruThreadByDriver.get(entry.driverKind) === entry.threadId
    ) {
      return this.warmThreadTtlMs;
    }
    return baseTtl;
  }

  private scheduleThreadIdleRelease(entry: LoadedThreadEntry, minDelayMs?: number): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.shuttingDown) {
      return;
    }
    if (
      this.hasActiveRunForThread(entry.threadId) ||
      this.hasPendingRequestsForThread(entry.threadId) ||
      this.backgroundCompaction.hasPendingForThread(entry.threadId)
    ) {
      return;
    }
    const ttlMs = this.effectiveThreadIdleTtlMs(entry);
    if (ttlMs <= 0) {
      return;
    }
    const elapsed = Math.max(0, this.nowImpl() - entry.lastActivityAt);
    const delayMs = Math.max(minDelayMs ?? 0, ttlMs - elapsed);
    const scheduledGen = entry.generation;
    const timer = setTimeout(() => {
      if (entry.idleTimer === timer) {
        entry.idleTimer = undefined;
      }
      void this.releaseIdleThread(entry.threadId, scheduledGen);
    }, delayMs);
    timer.unref?.();
    entry.idleTimer = timer;
  }

  private async releaseIdleThread(threadId: string, expectedGeneration: number): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    const entry = this.loadedThreads.get(threadId);
    if (!entry || entry.generation !== expectedGeneration) {
      return;
    }
    if (
      this.hasActiveRunForThread(threadId) ||
      this.hasPendingRequestsForThread(threadId) ||
      this.backgroundCompaction.hasPendingForThread(threadId) ||
      this.inFlightThreadUnloads.has(threadId)
    ) {
      return;
    }
    const ttlMs = this.effectiveThreadIdleTtlMs(entry);
    if (ttlMs <= 0) {
      return;
    }
    if (this.nowImpl() - entry.lastActivityAt < ttlMs) {
      this.scheduleThreadIdleRelease(entry);
      return;
    }
    const driver = this.drivers.get(entry.driverKind);
    if (!driver || !driver.capabilities.supportsResume) {
      return;
    }

    if (driver.hasPendingBackgroundWork) {
      let hasBackgroundWork = false;
      try {
        hasBackgroundWork = await driver.hasPendingBackgroundWork({
          threadId,
          ...(entry.nativeThreadId ? { nativeThreadId: entry.nativeThreadId } : {}),
        });
      } catch (err) {
        this.log?.("warn", "Failed to probe driver background work before idle release", {
          threadId,
          driverKind: entry.driverKind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (hasBackgroundWork) {
        const stillEntry = this.loadedThreads.get(threadId);
        if (
          !this.shuttingDown &&
          stillEntry === entry &&
          stillEntry.generation === expectedGeneration &&
          !this.hasActiveRunForThread(threadId) &&
          !this.hasPendingRequestsForThread(threadId) &&
          !this.backgroundCompaction.hasPendingForThread(threadId)
        ) {
          this.log?.("info", "Deferring idle thread release while agent background server is active", {
            threadId,
            driverKind: entry.driverKind,
          });
          this.scheduleThreadIdleRelease(stillEntry, this.effectiveDriverIdleTtlMs(entry.driverKind));
        }
        return;
      }
    }

    // Re-check synchronously after any await so a concurrent start_turn is never raced.
    if (this.shuttingDown) {
      return;
    }
    const current = this.loadedThreads.get(threadId);
    if (
      current !== entry ||
      current.generation !== expectedGeneration ||
      this.hasActiveRunForThread(threadId) ||
      this.hasPendingRequestsForThread(threadId) ||
      this.backgroundCompaction.hasPendingForThread(threadId) ||
      this.inFlightThreadUnloads.has(threadId)
    ) {
      return;
    }

    const { driverKind, instanceKey, nativeThreadId } = current;
    if (current.idleTimer) {
      clearTimeout(current.idleTimer);
      current.idleTimer = undefined;
    }
    this.loadedThreads.delete(threadId);
    if (this.mruThreadByDriver.get(driverKind) === threadId) {
      this.mruThreadByDriver.delete(driverKind);
    }
    this.mcpProxy.releaseThread(threadId);

    const unloadTask: Promise<void> = (async () => {
      try {
        await this.cleanupThreadAttachments(threadId);
        await driver.unloadThread({
          threadId,
          ...(instanceKey ? { instanceKey } : {}),
          ...(nativeThreadId ? { nativeThreadId } : {}),
          reason: "idle_timeout",
        });
        this.log?.("info", "Released idle thread session", {
          threadId,
          driverKind,
        });
      } catch (err) {
        this.log?.("warn", "Failed to unload idle thread cleanly", {
          threadId,
          driverKind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })().finally(() => {
      if (this.inFlightThreadUnloads.get(threadId)?.promise === unloadTask) {
        this.inFlightThreadUnloads.delete(threadId);
      }
    });

    this.inFlightThreadUnloads.set(threadId, { driverKind, promise: unloadTask });
    await unloadTask;
    if (!this.shuttingDown) {
      await this.tryReleaseIdleDriver(driverKind);
    }
  }

  private scheduleDriverIdleRelease(
    driverKind: AgentDriverKind,
    delayMs = this.effectiveDriverIdleTtlMs(driverKind),
  ): void {
    const existing = this.driverIdleTimers.get(driverKind);
    if (existing) {
      clearTimeout(existing);
      this.driverIdleTimers.delete(driverKind);
    }
    if (this.shuttingDown || this.idleSessionTtlMs <= 0 || delayMs <= 0) {
      return;
    }
    const driver = this.drivers.get(driverKind);
    if (!driver || !driver.releaseIdleSession || !driver.capabilities.supportsResume) {
      return;
    }
    if (
      this.hasLoadedThreadsForDriver(driverKind) ||
      this.hasActiveRunForDriver(driverKind) ||
      this.hasPendingRequestsForDriver(driverKind) ||
      this.backgroundCompaction.hasPendingForDriver(driverKind)
    ) {
      return;
    }
    const expectedGen = this.driverActivityGen.get(driverKind) ?? 0;
    const timer = setTimeout(() => {
      if (this.driverIdleTimers.get(driverKind) === timer) {
        this.driverIdleTimers.delete(driverKind);
      }
      void this.tryReleaseIdleDriver(driverKind, expectedGen);
    }, delayMs);
    timer.unref?.();
    this.driverIdleTimers.set(driverKind, timer);
  }

  private async tryReleaseIdleDriver(
    driverKind: AgentDriverKind,
    expectedGen?: number,
  ): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    if (
      expectedGen !== undefined &&
      (this.driverActivityGen.get(driverKind) ?? 0) !== expectedGen
    ) {
      return;
    }
    if (this.inFlightDriverReleases.has(driverKind)) {
      return;
    }
    if (
      this.hasLoadedThreadsForDriver(driverKind) ||
      this.hasActiveRunForDriver(driverKind) ||
      this.hasPendingRequestsForDriver(driverKind) ||
      this.backgroundCompaction.hasPendingForDriver(driverKind) ||
      this.hasInFlightUnloadsForDriver(driverKind)
    ) {
      return;
    }
    if (this.providerAuthManager.hasActiveAttempt(driverKind)) {
      this.scheduleDriverIdleRelease(driverKind);
      return;
    }
    const driver = this.drivers.get(driverKind);
    if (!driver || !driver.releaseIdleSession || !driver.capabilities.supportsResume) {
      return;
    }
    if (driver.hasActiveTurns?.()) {
      return;
    }

    let deferred = false;
    const releaseTask: Promise<void> = (async () => {
      try {
        const released = await driver.releaseIdleSession!();
        if (!released) {
          deferred = true;
        } else {
          this.log?.("info", "Released idle harness driver session", { driverKind });
        }
      } catch (err) {
        this.log?.("warn", "Failed to release idle driver session", {
          driverKind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })().finally(() => {
      if (this.inFlightDriverReleases.get(driverKind) === releaseTask) {
        this.inFlightDriverReleases.delete(driverKind);
      }
    });

    this.inFlightDriverReleases.set(driverKind, releaseTask);
    await releaseTask;

    if (
      deferred &&
      !this.shuttingDown &&
      !this.hasLoadedThreadsForDriver(driverKind) &&
      !this.hasActiveRunForDriver(driverKind) &&
      !this.hasPendingRequestsForDriver(driverKind)
    ) {
      this.scheduleDriverIdleRelease(driverKind);
    }
  }

  private async awaitPendingReleasesForStart(
    threadId: string,
    driverKind: AgentDriverKind,
  ): Promise<void> {
    while (true) {
      const pendingUnload = this.inFlightThreadUnloads.get(threadId)?.promise;
      const pendingDriverRelease = this.inFlightDriverReleases.get(driverKind);
      if (!pendingUnload && !pendingDriverRelease) {
        return;
      }
      await Promise.allSettled([
        ...(pendingUnload ? [pendingUnload] : []),
        ...(pendingDriverRelease ? [pendingDriverRelease] : []),
      ]);
    }
  }
}
